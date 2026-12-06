import { getParamMacro, paramNorm } from "../engine/cc-map";
import { SYNTH_PARAMS, PARAM_CHOICES } from "../engine/params";
import { STUDIO_MACRO_KEYS, studioMacroSupported } from "./studio-macro-keys";
import { drumPatternMidi } from "./track-drum-patterns";
import {maxDrumWindowHits} from "./drum-window-density";
import { LiveDrumSequence } from "./live-drum-sequence";
import { compileSharedDrumScore, SharedDrumTake, type SharedDrumPosition } from "./shared-drum-capture";
import { arpStepBeats } from "./track-arpeggiator";
/**
 * SY-1 Studio — Multi-Track Studio Engine, Shared Audio-Clock Transport,
 * Lookahead MIDI Scheduler, Live Mix Recorder & Deterministic 24-bit WAV Bounce.
 */

import {
  getAudioCtx,
  getAudioCtxIfAny,
  getMasterVolume,
  masterGainFor,
  onAudioContextStateChange,
  onMasterVolumeChange,
  unlockAudio
} from "../engine/bus";
import { encodeWav, ensureRecorderWorklet, RECORDER_MAX_SECONDS } from "../engine/daw";
import { trimCaptureWindow } from "./recording-window";
import { getTempo, onTempoChange, setTempo } from "../engine/tempo";

import { SharedStudioTransport, type StudioStartupTrace } from "./shared-studio-transport";
import { StudioTransportMachine, type TransportDecision } from "./transport-state";
import { prepareStudioModules } from "../engine/shared/studio-node.mjs";
import { MAX_WEB_LIVE } from "../engine/shared/studio-freeze-plan.mjs";
import type { NativeStudioSession } from "./native-studio-session";
import {renderSharedArrangement} from "../engine/shared/studio-offline.mjs";
import { preparedPlayback, preparedTrack, type PreparedMacroBinding } from "./prepared-playback";
import { encodeStudioMidi } from "./midi-io";
import {
  createProjectBlob,
  createProjectId,
  sanitizeProjectName,
  serializeStudioProject,
  slugifyFilename,
  validateStudioProject
} from "./project-io";
import { getStudioMachineDef, engineKindForMachine, SY1TrackEngine } from "./track-engine";
import { RegionEditor, nextHistorySeq } from "./region-editor";
import { cloneRegion, flattenRegions, type MidiRegion } from "./midi-regions";
import { createStudioMasterBus, disposeStudioMasterBus, type StudioMasterBus } from "./studio-master-bus";
export { createStudioMasterBus, disposeStudioMasterBus, makeStudioMasterClipCurve, type StudioMasterBus } from "./studio-master-bus";
import { StudioMetronome } from "./metronome";
import {
  normalizeMasterTrimDb,
  STUDIO_BEATS_PER_BAR,
  STUDIO_MAX_BARS,
  STUDIO_MAX_TRACKS,
  STUDIO_MIN_BARS,
  STUDIO_PPQ,
  STUDIO_PROJECT_FORMAT,
  STUDIO_PROJECT_VERSION,
  STUDIO_TICKS_PER_BAR,
  StudioMidiEvent,
  StudioNoteSpan,
  StudioProjectData,
  StudioProjectTrackData,
  StudioRecordingMode,
  StudioStemTake,
  StudioTake,
  StudioTrackSnapshot,
  StudioTransportSnapshot
} from "./types";

/**
 * Estimated peak RAM per stereo frame during live capture + 24-bit WAV encode:
 * 2 channels * 4 bytes (Float32 chunks) + 2 channels * 3 bytes (24-bit PCM buffer) = 14 bytes/frame.
 */
export const STUDIO_LIVE_BYTES_PER_FRAME = 14;
export const STUDIO_LIVE_RAM_BUDGET_DESKTOP = 256 * 1024 * 1024; // 256 MB
export const STUDIO_LIVE_RAM_BUDGET_MOBILE = 128 * 1024 * 1024;  // 128 MB (iPad / low-RAM safety)

export function getLiveRecordingRamBudgetBytes(): number {
  if (typeof navigator === "undefined") return STUDIO_LIVE_RAM_BUDGET_DESKTOP;
  const nav = navigator as Navigator & { deviceMemory?: number };
  const ua = nav.userAgent || "";
  const isTouchMobile =
    /iPad|iPhone|iPod/i.test(ua) ||
    (nav.maxTouchPoints > 1 && /Macintosh/i.test(ua));
  if (isTouchMobile || (typeof nav.deviceMemory === "number" && nav.deviceMemory <= 4)) {
    return STUDIO_LIVE_RAM_BUDGET_MOBILE;
  }
  return STUDIO_LIVE_RAM_BUDGET_DESKTOP;
}

const SCHEDULER_INTERVAL_MS = 25;
const LOOKAHEAD_SEC = 0.1;
// Experimental bounded native drum queue, separate from the normal transport cursor.
const DRUM_AHEAD_SEC = 1.5;
const DRUM_REFILL_SEC = 1.1;
const DRUM_MAX_WINDOW_HITS = 160;
/** Small live-AudioContext start headroom so beat 1 (tick 0) schedules cleanly ahead of ctx.currentTime without late clamping or inter-voice flam. */
const PLAY_START_LEAD_SEC = 0.05;
const SEEK_PLAY_LEAD_SEC = 0.025;
/** If the audio clock jumps further ahead than this (main-thread stall or iPad background sleep), re-anchor cleanly instead of burst-firing stale backlog. */
const SCHEDULER_STALL_THRESHOLD_SEC = 0.35;

interface LiveRecorderSession {
  ctx: AudioContext;
  node: AudioWorkletNode;
  sink: GainNode;
  source: AudioNode;
  chunks: Float32Array[][];
  frames: number;
  bpm: number;
  firstFrame: number | null;
  startAt: number | null;
}

export interface ScheduledDispatchRecord {
  trackId: string;
  event: StudioMidiEvent;
  audioTime: number;
  source?: "drum-preview";
}

export interface StudioEngineOptions {
  /** Custom clock source (for deterministic non-browser testing). */
  clockNow?: () => number;
  /** Disable binding to global tempo listener (for isolated unit tests). */
  isolatedTempo?: boolean;
  /** Initial BPM when isolatedTempo is true. */
  initialBpm?: number;
  /** Enable the experimental audio-clock scheduler in an isolated candidate build. */
  finiteScoreExperiment?: boolean;
}

const DEFAULT_TRACK_PRESETS = ["softKeys", "moogBass", "warmPad", "lead"];

/** One undoable track creation or deletion, ordered with the region history. */
type TrackStructureEdit = {
  seq: number;
  op: "add" | "remove";
  index: number;
  track: StudioProjectTrackData;
  focused: string;
  bytes: number;
};

export const STUDIO_TRACK_HISTORY_LIMIT = 20;
export const STUDIO_TRACK_HISTORY_MEMORY_BUDGET = 8 * 1024 * 1024;
const TRACK_RETAINED_BYTES = 96;
const TRACK_EVENT_RETAINED_BYTES = 40;

function trackSnapshotBytes(track: StudioProjectTrackData): number {
  const regions = track.regions || [];
  return regions.reduce((n, region) => n + TRACK_RETAINED_BYTES + region.events.length * TRACK_EVENT_RETAINED_BYTES,
    track.events.length * TRACK_EVENT_RETAINED_BYTES);
}

export class SY1StudioEngine {
  readonly regions = new RegionEditor({
    tracks: () => this.tracks,
    length: () => this.getTotalTicks(),
    focus: id => this.setFocusedTrack(id),
    recording: () => this.recording || this.preparingRecord,
    commit: ids => this.refreshRegionPlayback(ids),
    invalidateRedo: () => { this.structuralFuture = []; }
  });

  private refreshRegionPlayback(trackIds: readonly string[]): void {
    if(this.nativeSession){for(const id of trackIds){const t=this.getTrack(id);if(t?.events.length||t?.getRegions(this.getTotalTicks()).length)this.liveDrums.delete(id);}this.notify();return;}
    for(const id of trackIds){this.getTrack(id)?.cancelFiniteScore();this.finiteScoreTracks.delete(id);this.finiteDrumCursors.delete(id);}
    if (!this.playing) { this.notify(); return; }
    const changed = new Set(trackIds);
    if (!changed.size) return;
    const now = this.nowAudioTime();
    const secPerTick = this.secondsPerTick(this.anchorBpm);
    // Retain the shared cursor and every unedited track's already queued events.
    // Cancel only the affected tracks and refill their existing lookahead window.
    // Choke automation must be unwound newest-first.
    for(let i=this.scheduledTransportDrums.length-1;i>=0;i--){
      const hit=this.scheduledTransportDrums[i];
      if(changed.has(hit.track.id)&&hit.at>now)hit.handle?.cancel();
    }
    this.scheduledTransportDrums=this.scheduledTransportDrums.filter(hit=>!changed.has(hit.track.id));
    this.pendingDrumCapture = this.pendingDrumCapture.filter(hit => !changed.has(hit.track.id));
    for (const track of this.tracks) {
      if (!changed.has(track.id)) continue;
      track.cancelRegionPlayback(this.masterBus?.sum);
      this.playbackOpenNotes.delete(track.id);
      this.playbackSustainDown.delete(track.id);
      this.liveDrums.get(track.id)?.reset();
    }
    for (const [midi, tracks] of this.liveHeldTracksByMidi) {
      for (const id of changed) tracks.delete(id);
      if (!tracks.size) this.liveHeldTracksByMidi.delete(midi);
    }
    const wrap = this.pendingLoopWrap;
    const startAt = Math.max(now, wrap && now < wrap.at ? now : this.anchorAudioTime);
    const tick = this.getCurrentTick(now);
    if (startAt < this.cursorAudioTime) {
      if (wrap && now < wrap.at) {
        this.scheduleSegment(tick, wrap.end, startAt, secPerTick, changed);
        this.releasePlaybackNotes(wrap.at, changed);
        for (const id of changed) this.liveDrums.get(id)?.reset();
        this.scheduleSegment(wrap.start, this.cursorTick, wrap.at, secPerTick, changed);
      } else {
        this.scheduleSegment(tick, this.cursorTick, startAt, secPerTick, changed);
      }
    }
    this.stepScheduler(now);
    this.notifyKeys();
    this.notify();
  }

  private tracks: SY1TrackEngine[] = [];
  private structuralHistory: TrackStructureEdit[] = [];
  private structuralFuture: TrackStructureEdit[] = [];
  private trackSequence = 0;
  private focusedTrackId: string;
  private projectId = createProjectId();
  private projectName = "Untitled Project";
  private masterTrimDb = import.meta.env?.MODE==="candidate" ? -6 : 0;
  private preClipMeterBuf = new Float32Array(4096);
  private hasRestoredBpmPending = false;
  private masterBus: StudioMasterBus | null = null;
  private unsubMasterVol: (() => void) | null = null;
  private unsubTempo: (() => void) | null = null;
  private unsubAudioState: (() => void) | null = null;

  private active = false;
  private finiteScoreExperiment = false;
  private preparingFiniteScores = false;
  private finiteScoreTracks = new Set<string>();
  private finiteDrumCursors = new Map<string,{tick:number,revision:number,origin:number,period:number}>();
  private finiteDrumStats = {queued:0,missed:0,maxQueued:0};
  getFiniteDrumDiagnostics(){return {...this.finiteDrumStats};}
  getFiniteDrumTrackIds():string[]{return [...this.finiteDrumCursors.keys()];}
  private nativeSession: NativeStudioSession | null = null;
  private sharedTransport: SharedStudioTransport | null = null;
  private sharedStandby:{transport:SharedStudioTransport;ready:boolean;context:AudioContext;pending:Promise<void>}|null=null;
  private sharedStandbyTimer:ReturnType<typeof setTimeout>|null=null;
  getSharedStartDiagnostics(){return this.sharedTransport?.startDiagnostics??null;}
  isSharedStandbyReady(){return !!this.sharedStandby?.ready;}
  private clearSharedStandby(){
    if(this.sharedStandbyTimer!==null){clearTimeout(this.sharedStandbyTimer);this.sharedStandbyTimer=null;}
    const old=this.sharedStandby;this.sharedStandby=null;old?.transport.dispose();
  }
  private scheduleSharedStandby(){
    if(!this.sharedTransportActive()||!this.active||this.playing||this.recording||this.sharedPreparing||this.sharedTransport)return;
    if(this.sharedStandbyTimer!==null)clearTimeout(this.sharedStandbyTimer);
    this.sharedStandbyTimer=setTimeout(()=>{
      this.sharedStandbyTimer=null;
      const ctx=getAudioCtxIfAny();
      if(!ctx||ctx.state!=="running"||!this.active||this.playing||this.recording||this.preparingRecord||
         this.sharedTransport||this.sharedPreparing||this.sharedStopping||this.sharedDrumPreview||
         this.liveHeldTracksByMidi.size)return;
      let project:ReturnType<SY1StudioEngine["exportSharedPlayback"]>;
      try{project=this.exportSharedPlayback();}catch{return;}
      const tick=this.playheadTick>=this.getTotalTicks()?0:this.playheadTick;
      const previous=this.sharedStandby;
      if(previous&&!previous.ready)return;
      if(previous?.context===ctx&&previous.transport.matchesPrepared(project,tick))return;
      if(previous?.context===ctx){
        previous.ready=false;
        previous.pending=(async()=>{
          try{
            if(await previous.transport.refreshStandby(project,tick)&&this.sharedStandby===previous){
              previous.ready=true;this.scheduleSharedStandby();return;
            }
          }catch{}
          if(this.sharedStandby===previous){this.clearSharedStandby();this.scheduleSharedStandby();}
        })();
        return;
      }
      this.clearSharedStandby();
      const transport=this.makeSharedTransport(ctx);
      const entry={transport,ready:false,context:ctx,pending:Promise.resolve()};
      this.sharedStandby=entry;
      entry.pending=transport.prepareStandby(project,tick).then(()=>{
        if(this.sharedStandby===entry){entry.ready=true;this.scheduleSharedStandby();}
      }).catch(()=>{if(this.sharedStandby===entry)this.clearSharedStandby();});
    },80);
  }
  private sharedDrumPreview: { id: string; transport: SharedStudioTransport; unsubscribe: () => void } | null = null;
  /** A shared graph is being prepared for a Play that has not started yet. */
  private get sharedPreparing(): boolean {
    const state = this.transportState.getState();
    return state.phase === "preparing" && !state.recordIntent;
  }
  private capturingSharedEvent = false;
  private sharedStopping: Promise<void> | null = null;
  private sharedRecordingCycle = 0;
  private sharedArpOpen=new Map<string,Set<number>>();
  private sharedDrumRecordOrigin: number | null = null;
  private sharedDrumTake: SharedDrumTake | null = null;
  private sharedDrumBatch = false;

  private captureSharedDrumPosition(position: SharedDrumPosition, capture = this.recording): void {
    const take=this.sharedDrumTake;
    if(!take||!capture)return;
    let changed=false;
    this.sharedDrumBatch=true;
    try {
      take.advance(position,(id,hit)=>{
        const track=this.getTrack(id);
        if(!track?.armed)return;
        track.addEvent({type:"noteOn",tick:hit.tick,midi:hit.midi,velocity:hit.velocity});
        track.addEvent({type:"noteOff",tick:hit.end,midi:hit.midi});
        changed=true;
      });
    } finally {this.sharedDrumBatch=false;}
    if(changed){
      this.capturingSharedEvent=true;
      try {this.notify();}finally{this.capturingSharedEvent=false;}
    }
  }
  private sharedTransportActive(): boolean {
    return import.meta.env?.MODE === "candidate" && !this.nativeSession && !this.clockNowOverride && typeof window !== "undefined";
  }
  usesSharedTransport(): boolean { return this.sharedTransportActive(); }
  getSharedAudioDiagnostics() { return this.sharedTransport?.diagnostics ?? null; }
  isRecording(): boolean { return this.recording; }
  hasSharedLiveNotes(indices: ReadonlyMap<string, number>): boolean {
    for (const tracks of this.liveHeldTracksByMidi.values()) {
      for (const id of tracks) if (indices.has(id)) return true;
    }
    return false;
  }
  private sharedError(reason: unknown): void {
    const message = reason instanceof Error ? reason.message : String(reason);
    window.dispatchEvent(new CustomEvent("sy1-studio-take-error", { detail: message }));
    this.sharedTransport?.dispose();
    void this.stop(true);
  }

  private makeSharedTransport(context:AudioContext):SharedStudioTransport{
    let started = false, observedStartFrame=-1;
    const transport = new SharedStudioTransport(this, context, position => {
      if (this.sharedTransport !== transport || this.sharedPreparing) return;
      if(observedStartFrame!==transport.startFrame){observedStartFrame=transport.startFrame;started=false;}
      if(position.frame<transport.startFrame&&this.countInEnd===null)return;
      this.playheadTick = position.beat * STUDIO_PPQ;
      this.captureSharedDrumPosition(position);
      if (position.playing) {
        started = true;
        // The count-in is over: the machine opens capture at this anchor and
        // only here, so a Stop during count-in never finalizes an empty take.
        this.transportState.beginCapture();
        this.finishSharedRecordingCycle(position.cycle);
        const at = position.frame / context.sampleRate;
        this.dispatchRecordingStart(at);
        this.metronome.schedule(context, context.currentTime, at, position.beat, this.bpm, this.clickEnabled, null, null);
      } else if (started || this.playheadTick >= this.getTotalTicks()) void this.stop(true);
      else if (this.countInEnd !== null && this.countInStart !== null) {
        this.metronome.schedule(context, context.currentTime, this.countInEnd, position.beat,
          this.bpm, this.clickEnabled, this.countInStart, this.countInEnd);
      }
    }, reason => {
      if (this.sharedTransport === transport) this.sharedError(reason);
      else if(this.sharedStandby?.transport===transport)this.clearSharedStandby();
    }, undefined, reason => {
      if (this.sharedTransport === transport) {
        const detail = reason instanceof Error ? reason.message : String(reason);
        window.dispatchEvent(new CustomEvent("sy1-studio-take-error", { detail }));
      }
    });
    return transport;
  }

  private async playShared(countInSeconds: number, approved?: TransportDecision): Promise<void> {
    // The machine decides whether this Play starts a run, queues behind a Stop
    // receipt or is refused while another start owns the graph.
    const decision = approved ?? this.transportState.request("play", { tick: this.playheadTick });
    if (decision.refusal) return;
    // A queued Play must unlock in the original gesture even before it owns preparation.
    if (!decision.actions.includes("prepare")) {
      if (decision.actions.includes("unlock-audio")) unlockAudio();
      return;
    }
    const epoch = decision.state.epoch;
    const requestedAt=performance.now(),requestedEpoch=Date.now();
    const trace:StudioStartupTrace | undefined = new URLSearchParams(location.search).has("startupProfile") ? {
      userActivation:navigator.userActivation?.isActive??null,
      initialContextState:getAudioCtxIfAny()?.state??null,
      requestEpochMs:performance.timeOrigin+requestedAt,
      main:[]
    } : undefined;
    const mark=trace?(label:string)=>trace.main.push({label,ms:performance.now()-requestedAt}):undefined;
    // Resume in the Play gesture, including Play while a Stop receipt is in flight.
    // WebKit can require transient activation even for an existing context.
    mark?.("unlockRequested");
    unlockAudio();
    mark?.("unlockReturned");
    const context = getAudioCtxIfAny();
    if (!context) { this.sharedError("AudioContext unavailable"); return; }
    if(this.sharedStopping)await this.sharedStopping;
    // This decision already owns the preparing phase. Do not reject its own start.
    if(epoch!==this.transportEpoch || this.transportState.getState().phase!=="preparing" || this.sharedStopping) return;
    this.stopDrumPreview();
    this.allNotesOff();
    // Audition uses the legacy WebAudio track graphs while stopped. They must
    // not continue consuming render time beside the shared Studio engine.
    for (const track of this.tracks) if (track.isAudioAttached()) track.detachAudio();
    disposeStudioMasterBus(this.masterBus);
    this.masterBus = null;
    this.unsubMasterVol?.();
    this.unsubMasterVol = null;
    const tick = this.playheadTick >= this.getTotalTicks() ? 0 : this.playheadTick;
    const standby=this.sharedStandby;
    if(this.sharedStandbyTimer!==null){clearTimeout(this.sharedStandbyTimer);this.sharedStandbyTimer=null;}
    let warm=false;
    if(standby?.context===context&&!this.recording&&!countInSeconds){
      try{
        await standby.pending;
        if(epoch!==this.transportEpoch)return;
        if(this.sharedStandby===standby&&standby.ready)warm=await standby.transport.refreshStandby(this.exportSharedPlayback(),tick);
      }catch{}
    }
    if(epoch!==this.transportEpoch)return;
    const transport=warm?standby!.transport:this.makeSharedTransport(context);
    if(warm)this.sharedStandby=null;
    this.clearSharedStandby();
    this.sharedTransport = transport;
    this.sharedRecordingCycle = 0;
    this.sharedArpOpen.clear();
    try {
      mark?.("resumeCheck");
      if (context.state !== "running") await context.resume();
      mark?.("contextRunning");
      if (epoch !== this.transportEpoch) return;
      await transport.start(tick, countInSeconds, async () => {
        if (epoch !== this.transportEpoch) return;
        // The graph and its capacity check are complete. Do not collect silent
        // PCM or run the recorder during expensive graph preparation.
        if (this.recording && this.sharedCaptureMix) await this.prepareOptionalMixCapture(context, transport.output);
      },requestedAt,requestedEpoch,trace);
      // The graph is prepared. The machine decides whether this run still
      // starts the clock or a newer Stop has superseded it.
      const settled = this.transportState.settle(epoch, "ready");
      if (settled.refusal || !settled.actions.includes("start-clock")) return;
      const startAt = transport.startFrame / context.sampleRate;
      this.playheadTick = transport.position.beat * STUDIO_PPQ;
      this.anchorAudioTime = startAt;
      if(!countInSeconds&&this.clickEnabled)
        this.metronome.schedule(context,Math.min(context.currentTime,startAt),startAt,this.playheadTick/STUDIO_PPQ,
          this.bpm,true,null,null);
      if (countInSeconds) {
        this.countInStart = startAt - countInSeconds;
        this.countInEnd = startAt;
        this.metronome.schedule(context, context.currentTime, startAt, this.playheadTick / STUDIO_PPQ,
          this.bpm, this.clickEnabled, startAt - countInSeconds, startAt);
      }
      if (this.recording) {
        this.recordingStartAt = startAt;
        if (this.recorder) this.recorder.startAt = startAt;
        this.sharedDrumTake=transport.createDrumTake();
      }
    } catch (reason) {
      this.transportState.settle(epoch, "failed");
      if (this.sharedTransport === transport) this.sharedError(reason);
    } finally {
      this.notify();
    }
  }

  private sharedCaptureMix = false;
  private finishSharedRecordingCycle(cycle: number): void {
    if (!this.recording || cycle <= this.sharedRecordingCycle) return;
    this.sharedRecordingCycle = cycle;
    this.closeLiveRecordedNotes(this.getLoopEndTick(), this.getLoopStartTick(),true);
  }

  /** Render-confirmed direct and generated MIDI. The raw key receipt is
   * intentionally not a recording source for the shared engine. */
  captureSharedPerformance(batch:readonly {trackId:string;tick:number;cycle:number;frame:number;status:number;a:number;b:number;arp:boolean}[],rate:number):void {
    for(const event of batch){
      const track=this.getTrack(event.trackId),at=event.frame/rate;
      if(!track?.armed||!this.canCapturePerformanceAt(at))continue;
      this.finishSharedRecordingCycle(event.cycle);
      const tick=Math.round(event.tick);
      if(event.status===0x90&&event.b>0){
        this.recordNoteOn(track,event.a,event.b/127,tick,at);
        if(event.arp){
          let pitches=this.sharedArpOpen.get(track.id);
          if(!pitches){pitches=new Set();this.sharedArpOpen.set(track.id,pitches);}
          pitches.add(event.a);
        }
      }else if(event.status===0x80||(event.status===0x90&&event.b===0)){
        this.recordNoteOff(track,event.a,tick,at);
        this.sharedArpOpen.get(track.id)?.delete(event.a);
      }else if(event.status===0xe0)this.addRecordedEvent(track,{type:"pitchBend",tick,value:((event.b<<7|event.a)-8192)/8192},at);
      else if(event.status===0xb0)this.addRecordedEvent(track,{type:"cc",tick,cc:event.a,value:event.b},at);
    }
  }

  private sharedMidi(track: SY1TrackEngine, status: number, a: number, b: number): void {
    const preview = this.sharedDrumPreview;
    if (preview) {
      if (preview.id === track.id) preview.transport.midi(track.id, status, a, b);
      return;
    }
    const transport = this.sharedTransport;
    if (!transport) return;
    if (track.freezeMode === "frozen") {
      window.dispatchEvent(new CustomEvent("sy1-studio-take-error", { detail: "Unfreeze the track before playing live MIDI" }));
      return;
    }
    // Keep acknowledgement ordering for input/control diagnostics; record
    // only the renderer's performance trace (which substitutes ARP output).
    transport.midi(track.id,status,a,b,this.recording&&track.armed?()=>{}:undefined);
  }
  setNativeSession(session:NativeStudioSession):void { if(this.active||this.playing)throw Error("Studio must be closed");this.nativeSession=session; }
  isNativeSession():boolean{return this.nativeSession!==null;}
  saveNativeProject():void{this.nativeSession?.save();}
  private nativeCountInBeat=0;
  acceptNativeTransport(tick:number,playing:boolean,recording:boolean,countInBeat=0):void {
    if(!this.nativeSession)return;
    const changed=this.playing!==playing||this.recording!==recording||(!playing&&this.playheadTick!==tick);
    this.nativeCountInBeat=playing&&Number.isInteger(countInBeat)&&countInBeat>=1&&countInBeat<=4?countInBeat:0;
    this.playheadTick=Math.max(0,Math.min(this.getTotalTicks(),tick));
    // The native engine owns this clock: adopt its run instead of deciding one.
    this.transportState.adopt(playing,recording,this.playheadTick);
    if(changed)this.notify();
  }
  /**
   * One authoritative transport state machine. Every Play, Record, Stop, Pause
   * and Seek is routed through it, so its phases are the only source of truth
   * and the engine keeps no second copy of them. The contract lives in
   * `transport-state.ts`; the native session is the one external owner and
   * publishes into it through `adopt`.
   */
  private readonly transportState = new StudioTransportMachine();
  /** The render clock is anchored: count-in, playback or capture. */
  private get playing(): boolean { return this.transportState.isRunning(); }
  /** Record is armed through count-in and capturing once the anchor arrives. */
  private get recording(): boolean {
    const state = this.transportState.getState();
    return state.recordIntent || state.phase === "recording";
  }
  private get transportEpoch(): number { return this.transportState.getState().epoch; }
  /** A Record is preparing its graph or its capture boundary. */
  private get preparingRecord(): boolean {
    const state = this.transportState.getState();
    return state.phase === "preparing" && state.recordIntent;
  }
  /** A take is closing behind a Stop or Pause receipt. */
  private get finalizingRecord(): boolean { return this.transportState.getState().phase === "stopping"; }
  private countInStart: number | null = null;
  private countInEnd: number | null = null;
  // The capture boundary is not the moving transport anchor (which changes at loops).
  private recordingStartAt: number | null = null;
  private pendingRecordingStart: ((at: number) => void) | null = null;
  // Standalone generated notes are heard directly. Avoid monitoring them a second
  // time through the MIDI lookahead on the same pass; later loop passes replay them.
  private performanceCaptureTimes = new WeakMap<StudioMidiEvent, number>();
  private metronome = new StudioMetronome();
  private clickEnabled = false;
  private countInEnabled = false;
  private recordingMode: StudioRecordingMode = "overdub";
  private loopEnabled = true;
  private bars = 8;
  private loopStartBar = 1;
  private loopEndBar = 8;

  private bpm: number;
  private tapTimes: number[] = [];
  private playheadTick = 0;
  private anchorAudioTime = 0;
  private anchorTick = 0;
  private anchorBpm: number;

  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private drumPreview: {
    track: SY1TrackEngine;
    voice: SY1TrackEngine;
    sequence: LiveDrumSequence;
    scheduled: {tick:number;midi:number;velocity:number;at:number;handle?: ReturnType<SY1TrackEngine['scheduleDrumNote']>}[];
    anchorTime: number;
    anchorTick: number;
    cursorTick: number;
    unsubscribe: () => void;
  } | null = null;
  private liveDrums = new Map<string, LiveDrumSequence>();
  // Explicit instrument recording may overdub on an occupied track. Original
  // arrangement hits remain the playback source at colliding tick/note pairs.
  private patternOverdub = new Map<string, Set<string>>();
  private patternCapturedEvents = new WeakSet<StudioMidiEvent>();
  private pendingDrumCapture: {track: SY1TrackEngine; tick: number; midi: number; velocity: number; duration: number; at: number}[] = [];
  // Future transport-owned percussion events retain their audio cancellation
  // handle and the corresponding capture record. Never re-trigger a sounding hit.
  private scheduledTransportDrums: {track:SY1TrackEngine;tick:number;midi:number;velocity:number;at:number;handle?:ReturnType<SY1TrackEngine['scheduleDrumNote']>;capture?:SY1StudioEngine['pendingDrumCapture'][number]}[]=[];
  private recordedDrumHits = new Set<string>();
  private liveArpTimer: ReturnType<typeof setInterval> | null = null;
  // Per-session transport telemetry; bounded scalar counters, no per-tick logs.
  private schedulerStats = { calls: 0, underruns: 0, severeStalls: 0, maxLateMs: 0, maxWorkMs: 0, skippedNoteOns: 0, seamRecoveries: 0 };
  getSchedulerDiagnostics() { return { ...this.schedulerStats }; }
  resetSchedulerDiagnostics(): void {
    this.schedulerStats = { calls: 0, underruns: 0, severeStalls: 0, maxLateMs: 0, maxWorkMs: 0, skippedNoteOns: 0, seamRecoveries: 0 };
  }
  private cursorAudioTime = 0;
  private cursorTick = 0;
  private playbackOpenNotes = new Map<string, Set<number>>();
  private playbackSustainDown = new Set<string>();
  private liveHeldTracksByMidi = new Map<number, Set<string>>();
  private liveSustainOwners=new Set<string>();
  private liveRecordedOpenNotes = new Map<string, Map<number, { tick: number; velocity: number }>>();
  private pendingLoopWrap: { at: number; end: number; start: number } | null = null;

  private nativeAudioTake:{take:number;bpm:number;frames:number;rate:number}|null=null;
  private nativeLiveTake:{take:number;frames:number;sampleRate:number;durationSec:number;bpm:number;path:string}|null=null;
  getNativeLiveTake(){return this.nativeLiveTake;}
  beginNativeAudioTake(take:number):void {
    this.nativeAudioTake={take,bpm:this.bpm,frames:0,rate:0};this.nativeLiveTake=null;
    this.lastLiveTake=null;this.liveRecWarning='';
  }
  acceptNativeAudioFrame(raw:unknown):void {
    const pending=this.nativeAudioTake;if(!pending||!raw||typeof raw!=='object')return;
    const f=raw as {completedTake?:number;audioFile?:{take:number;frames:number;rate:number;error:string;path:string}};
    const file=f.audioFile;
    if(file?.take===pending.take){
      if(Number.isInteger(file.rate)&&file.rate>=8000&&file.rate<=384000)pending.rate=file.rate;
      if(Number.isSafeInteger(file.frames)&&file.frames>=pending.frames)pending.frames=file.frames;
      if(file.error)this.liveRecWarning=file.error;
    }
    if(f.completedTake!==pending.take)return;
    this.nativeAudioTake=null;
    if(!file||file.take!==pending.take||file.error||typeof file.path!=='string'||!file.path||!Number.isSafeInteger(file.frames)||file.frames<=0||!Number.isInteger(file.rate)||file.rate<8000||file.rate>384000||file.frames>file.rate*1800){
      this.liveRecWarning=file?.error||'Native WAV incomplete; MIDI retained';
    }else this.nativeLiveTake={take:pending.take,frames:file.frames,sampleRate:file.rate,durationSec:file.frames/file.rate,bpm:pending.bpm,path:file.path};
    this.notify();
  }
  cancelNativeAudioTake():void {
    if(this.nativeAudioTake){this.nativeAudioTake=null;this.liveRecWarning='Native WAV capture cancelled';this.notify();}
  }
  private recorder: LiveRecorderSession | null = null;
  private lastLiveTake: StudioTake | null = null;
  private liveRecWarning = "";
  private maxLiveRamBytes: number = getLiveRecordingRamBudgetBytes();

  private clockNowOverride: (() => number) | null;
  private isolatedTempo: boolean;
  private masterMeterBuf: Float32Array | null = null;
  private stateListeners = new Set<() => void>();
  private keyHighlightListener: (() => void) | null = null;
  private dispatchObserver: ((rec: ScheduledDispatchRecord) => void) | null = null;

  constructor(opts: StudioEngineOptions = {}) {
    this.finiteScoreExperiment=!!opts.finiteScoreExperiment;
    this.clockNowOverride = opts.clockNow || null;
    this.isolatedTempo = !!opts.isolatedTempo;
    this.bpm = opts.initialBpm ?? getTempo();
    this.anchorBpm = this.bpm;

    // Phase 1 initializes with two truly independent SY-1 tracks (expandable to 4)
    const t1 = this.createTrackInstance(1, DEFAULT_TRACK_PRESETS[0], true);
    const t2 = this.createTrackInstance(2, DEFAULT_TRACK_PRESETS[1], false);
    this.tracks.push(t1, t2);
    this.focusedTrackId = t1.id;
    this.recomputeAudibility();

    if (!this.isolatedTempo) {
      this.unsubTempo = onTempoChange((nextBpm) => this.handleTempoChange(nextBpm));
    }
    this.unsubAudioState = onAudioContextStateChange((state, ctx) => {
      this.handleAudioContextStateChange(state, ctx.currentTime);
      if(state==="running")this.scheduleSharedStandby();
      else this.clearSharedStandby();
    });
  }

  private createTrackInstance(index: number, presetId: string, armed: boolean): SY1TrackEngine {
    const track = new SY1TrackEngine({
      id: `track-${index}`,
      name: `SY-1 Track ${index}`,
      presetId,
      volume: 1,
      pan: 0,
      midiChannel: 0
    });
    track.armed = armed;
    track.syncTempo(this.bpm);
    track.onChange(() => this.notify());
    return track;
  }

  // -------------------------------------------------------------- listeners ----
  onChange(cb: () => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  setKeyHighlightListener(cb: (() => void) | null): void {
    this.keyHighlightListener = cb;
  }

  /** Optional observer for automated scheduler timing & loop verification. */
  setDispatchObserver(cb: ((rec: ScheduledDispatchRecord) => void) | null): void {
    this.dispatchObserver = cb;
  }

  /** Explicit opt-in on the audit branch; never persisted or enabled by default. */
  setFiniteScoreExperiment(enabled:boolean):void {
    if(this.playing||this.preparingFiniteScores)throw Error("Stop playback before changing scheduler mode.");
    this.finiteScoreExperiment=!!enabled;
    this.notify();
  }
  isFiniteScoreExperimentEnabled():boolean{return this.finiteScoreExperiment;}
  getFiniteScoreTrackIds():string[]{return [...this.finiteScoreTracks];}
  private fallbackRecordingScores():void {
    const affected=[...this.finiteScoreTracks,...this.finiteDrumCursors.keys()].filter(id=>this.getTrack(id)?.armed);
    if(affected.length)this.refreshRegionPlayback(affected);
  }
  private fallbackFiniteScores():void {
    if(this.finiteScoreTracks.size||this.finiteDrumCursors.size)this.refreshRegionPlayback([...this.finiteScoreTracks,...this.finiteDrumCursors.keys()]);
  }

  private notify(): void {
    if (this.sharedDrumBatch) return;
    if (!this.capturingSharedEvent) this.sharedTransport?.requestSync();
    this.scheduleSharedStandby();
    this.stateListeners.forEach((cb) => cb());
  }

  private notifyKeys(): void {
    if (this.keyHighlightListener) this.keyHighlightListener();
  }

  // ------------------------------------------------------------- lifecycle ----
  setActive(on: boolean): void {
    if (this.active === on) return;
    this.active = on;
    if(!on)this.clearSharedStandby();
    if (this.nativeSession) {
      try { if(on)this.nativeSession.activate();else this.nativeSession.deactivate(); } catch(e){this.active=!on;this.nativeSession.error(e);return;}
      this.transportState.adopt(false,false,this.playheadTick);this.notify();return;
    }
    if (on) {
      if (this.sharedTransportActive()) {
        // Compilation does not need an audio gesture. Play reuses this
        // promise, and a failed prefetch is retried by the normal loader.
        void prepareStudioModules("./shared-studio/", {
          sharedPreparation: import.meta.env?.VITE_MOWJ_SHARED_PREPARATION === "1"
        }).catch(() => {});
      }
      // If a saved project was hydrated while Studio was closed, sync its BPM to central tempo now
      if (this.hasRestoredBpmPending && !this.isolatedTempo) {
        this.hasRestoredBpmPending = false;
        setTempo(this.bpm);
      }
    } else {
      void this.stop();
      this.allNotesOff();
    }
    this.notify();
  }

  isActive(): boolean {
    return this.active;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  getRecordingMode(): StudioRecordingMode {
    return this.recordingMode;
  }

  getRecordingSettings() {
    const base: { metronome: boolean; countIn: boolean; clickVolume: number; mode?: StudioRecordingMode } = {
      metronome: this.clickEnabled,
      countIn: this.countInEnabled,
      clickVolume: this.metronome.volume
    };
    if (this.recordingMode !== "overdub") {
      base.mode = this.recordingMode;
    }
    return base;
  }
  setRecordingSettings(settings: {
    metronome?: boolean;
    countIn?: boolean;
    clickVolume?: number;
    mode?: StudioRecordingMode;
  }) {
    if (settings.metronome !== undefined) { this.clickEnabled = settings.metronome; this.metronome.cancel(); }
    if (settings.countIn !== undefined) this.countInEnabled = settings.countIn;
    if (settings.clickVolume !== undefined) this.metronome.setVolume(settings.clickVolume);
    if (settings.mode === "overdub" || settings.mode === "takes" || settings.mode === "replace") {
      this.recordingMode = settings.mode;
    }
    this.notify();
  }
  getCountInBeat(): number {
    if(this.nativeSession)return this.nativeCountInBeat;
    const now = this.nowAudioTime();
    return this.countInStart !== null && this.countInEnd !== null && now < this.countInEnd
      ? Math.max(1, Math.min(4, Math.floor((now - this.countInStart) * this.bpm / 60) + 1)) : 0;
  }

  /** Audio-clock gate shared by live input and the standalone performance recorder. */
  canCapturePerformanceAt(at: number): boolean {
    return this.recording && this.playing && this.recordingStartAt !== null &&
      Number.isFinite(at) && at >= this.recordingStartAt - 1e-6;
  }

  /** Notify a one-shot producer only when its start falls within the audio lookahead.
   * The callback must schedule against `at`, not a wall-clock timer. */
  private dispatchRecordingStart(now: number): void {
    const callback = this.pendingRecordingStart;
    const at = this.recordingStartAt;
    if (!callback || !this.recording || !this.playing || at === null || at > now + LOOKAHEAD_SEC) return;
    this.pendingRecordingStart = null;
    callback(Math.max(now, at));
  }

  /** Capture the original synth's sounding MIDI; never trigger a second voice. */
  capturePerformanceMidi(trackId: string, bytes: readonly number[], at: number): void {
    if (!this.canCapturePerformanceAt(at)) return;
    const track = this.getTrack(trackId);
    if (!track) return;
    this.finishRecordingLoopBoundary(this.nowAudioTime());
    let eventTick = this.getCurrentTick(at);
    if (this.sharedTransport && !this.active) {
      const position = this.sharedTransport.position;
      const rate = this.sharedTransport.output.context.sampleRate;
      eventTick = position.beat * STUDIO_PPQ + (at - position.frame / rate) * this.ticksPerSecond(this.bpm);
      if (this.loopEnabled && eventTick >= this.getLoopEndTick()) {
        const start = this.getLoopStartTick(), length = this.getLoopEndTick() - start;
        eventTick = start + (eventTick - start) % length;
      }
    }
    const tick = Math.round(Math.max(0, Math.min(this.getTotalTicks(), eventTick)));
    const cmd = bytes[0] & 0xf0, midi = bytes[1] & 127, value = bytes[2] & 127;
    if (cmd === 0x90 && value > 0) {
      this.recordNoteOn(track, midi, value / 127, tick, at);
    } else if (cmd === 0x80 || (cmd === 0x90 && value === 0)) {
      this.recordNoteOff(track, midi, tick, at);
    } else if (cmd === 0xe0) {
      this.addRecordedEvent(track, {type:"pitchBend",tick,value:((value<<7|midi)-8192)/8192}, at);
    } else if (cmd === 0xb0 && (midi === 1 || midi === 64)) {
      this.addRecordedEvent(track, {type:"cc",tick,cc:midi,value}, at);
    }
  }

  /**
   * Handle AudioContext state transitions (especially iPadOS Safari "interrupted" / "suspended" -> "running").
   * Releases active voices cleanly on interrupt and re-anchors the scheduler clock cleanly on resume so no
   * stuck notes or burst-fire backlog clicks occur.
   */
  handleAudioContextStateChange(state: string, nowAudioTime = this.nowAudioTime()): void {
    if (state === "interrupted" || state === "suspended") {
      if(this.sharedTransport){
        // The AudioContext clock itself stops during an OS interruption.
        // The native timeline resumes from its existing sample position.
        // Releasing input gates must not panic or rewind the backing score.
        this.releaseKeyboardNotes([...this.liveHeldTracksByMidi.keys()]);
        this.metronome.cancel();
        return;
      }
      this.finiteScoreTracks.clear();
      this.finiteDrumCursors.clear();
      this.stopDrumPreview();
      this.flushDrumCapture(nowAudioTime, true);
      this.cancelTransportDrums();
      this.pendingDrumCapture = [];
      this.metronome.cancel();
      if (this.playing || this.active) {
        this.releasePlaybackNotes(0);
        this.stopLiveArpTimer();
        for (const t of this.tracks) t.allNotesOff(0);
        this.liveHeldTracksByMidi.clear();
        this.notifyKeys();
      }
      return;
    }
    if (state === "running" && this.playing && !this.sharedTransport) {
      if (this.getCountInBeat()) { this.stepScheduler(nowAudioTime); return; }
      const resyncTick = this.getCurrentTick(nowAudioTime);
      for (const sequence of this.liveDrums.values()) sequence.reset();
      this.anchorAudioTime = nowAudioTime;
      this.anchorTick = resyncTick;
      this.anchorBpm = this.bpm;
      this.cursorAudioTime = nowAudioTime;
      this.cursorTick = resyncTick;
      this.stepScheduler(nowAudioTime);
    }
  }

  /** Lazily attach StudioMasterBus and all tracks to the single shared AudioContext. */
  async ensureAudio(): Promise<AudioContext | null> {
    if(this.nativeSession)return null;
    if(this.sharedTransport || this.sharedDrumPreview)return getAudioCtxIfAny();
    if (typeof window === "undefined") return null;
    unlockAudio();
    const ctx = getAudioCtx();
    if (!ctx) return null;

    if (!this.masterBus || this.masterBus.ctx !== ctx) {
      disposeStudioMasterBus(this.masterBus);
      this.masterBus = createStudioMasterBus(ctx, { connectToDestination: true, trimDb: this.masterTrimDb });
      if (this.unsubMasterVol) this.unsubMasterVol();
      this.unsubMasterVol = onMasterVolumeChange((v) => {
        if (this.masterBus && this.masterBus.ctx === ctx) {
          this.masterBus.out.gain.setTargetAtTime(masterGainFor(v), ctx.currentTime, 0.015);
        }
      });
    }

    await Promise.all(this.tracks.map((t) => t.attachAudio(ctx, this.masterBus!.sum)));
    return ctx;
  }

  /** Synchronous kick for immediate audio unlock + bus attachment inside a user gesture. */
  prepareAudioSync(onlyTrack?:SY1TrackEngine): AudioContext | null {
    if(this.nativeSession)return null;
    if(this.sharedTransport || this.sharedDrumPreview)return getAudioCtxIfAny();
    if (typeof window === "undefined") return null;
    unlockAudio();
    const ctx = getAudioCtx();
    if (!ctx) return null;
    if (!this.masterBus || this.masterBus.ctx !== ctx) {
      disposeStudioMasterBus(this.masterBus);
      this.masterBus = createStudioMasterBus(ctx, { connectToDestination: true, trimDb: this.masterTrimDb });
      if (this.unsubMasterVol) this.unsubMasterVol();
      this.unsubMasterVol = onMasterVolumeChange((v) => {
        if (this.masterBus && this.masterBus.ctx === ctx) {
          this.masterBus.out.gain.setTargetAtTime(masterGainFor(v), ctx.currentTime, 0.015);
        }
      });
    }
    for (const t of onlyTrack?[onlyTrack]:this.tracks) {
      if (!t.isAudioAttached()) {
        void t.attachAudio(ctx, this.masterBus.sum);
      }
    }
    this.scheduleSharedStandby();
    return ctx;
  }

  getMasterBus(): StudioMasterBus | null {
    return this.masterBus;
  }

  /** Zero-allocation instantaneous master output level (0..1) for the Mixer master meter. */
  getMasterTrimDb():number{return this.masterTrimDb;}
  setMasterTrimDb(db:number):void {
    const next=normalizeMasterTrimDb(db);
    if(next===this.masterTrimDb)return;
    this.applyMasterTrim(next);
    this.notify();
  }
  private applyMasterTrim(db:number):void{
    this.masterTrimDb=db;
    const bus=this.masterBus;
    if(bus){
      const now=bus.ctx.currentTime;
      bus.trim.gain.cancelScheduledValues(now);
      bus.trim.gain.setTargetAtTime(Math.pow(10,db/20),now,.012);
    }
  }
  /** Recent stereo sample-peak snapshot before the safety clipper, not true peak. */
  readMasterPreClipPeak():number{
    if (this.sharedTransport?.diagnostics) return this.sharedTransport.diagnostics.prePeak;
    let peak=0;
    for(const a of this.masterBus?.preClipAnalysers??[]){
      a.getFloatTimeDomainData(this.preClipMeterBuf as any);
      for(let i=0;i<this.preClipMeterBuf.length;i++)peak=Math.max(peak,Math.abs(this.preClipMeterBuf[i]));
    }
    return peak;
  }
  readMasterMeterLevel(): number {
    if (this.sharedTransport?.diagnostics) return this.sharedTransport.diagnostics.outputPeak;
    if (!this.masterBus) return 0;
    const an = this.masterBus.analyser;
    if (!an || typeof an.getFloatTimeDomainData !== "function") return 0;
    const len = an.fftSize || 2048;
    if (!this.masterMeterBuf || this.masterMeterBuf.length !== len) {
      this.masterMeterBuf = new Float32Array(len);
    }
    an.getFloatTimeDomainData(this.masterMeterBuf as any);
    let peak = 0;
    for (let i = 0; i < len; i++) {
      const a = Math.abs(this.masterMeterBuf[i]);
      if (a > peak) peak = a;
    }
    return Math.min(1, peak);
  }

  // ----------------------------------------------------------------- clock ----
  nowAudioTime(): number {
    if (this.clockNowOverride) return this.clockNowOverride();
    const ctx = getAudioCtxIfAny();
    if (ctx) return ctx.currentTime;
    return typeof performance !== "undefined" ? performance.now() / 1000 : Date.now() / 1000;
  }

  getTotalTicks(): number {
    return this.bars * STUDIO_TICKS_PER_BAR;
  }

  getLoopStartTick(): number {
    return (this.loopStartBar - 1) * STUDIO_TICKS_PER_BAR;
  }

  getLoopEndTick(): number {
    return this.loopEndBar * STUDIO_TICKS_PER_BAR;
  }

  ticksPerSecond(bpm = this.bpm): number {
    return (bpm / 60) * STUDIO_PPQ;
  }

  secondsPerTick(bpm = this.bpm): number {
    return 60 / (bpm * STUDIO_PPQ);
  }

  getCurrentTick(atAudioTime = this.nowAudioTime()): number {
    if(this.nativeSession || this.sharedTransport)return this.playheadTick;
    if (!this.playing) return this.playheadTick;
    const wrap = this.pendingLoopWrap;
    if (wrap && atAudioTime < wrap.at) {
      return Math.max(0, wrap.end - (wrap.at - atAudioTime) * this.ticksPerSecond(this.anchorBpm));
    }
    const elapsedSec = Math.max(0, atAudioTime - this.anchorAudioTime);
    const rawTick = this.anchorTick + elapsedSec * this.ticksPerSecond(this.anchorBpm);
    if (this.loopEnabled) {
      const start = this.getLoopStartTick();
      const end = this.getLoopEndTick();
      const span = Math.max(STUDIO_TICKS_PER_BAR, end - start);
      if (rawTick >= end) {
        return start + ((rawTick - start) % span);
      }
      return Math.max(0, rawTick);
    }
    return Math.min(this.getTotalTicks(), Math.max(0, rawTick));
  }

  // ---------------------------------------------------------------- tracks ----
  getTracks(): SY1TrackEngine[] {
    return this.tracks;
  }

  getTrack(id: string): SY1TrackEngine | undefined {
    return this.tracks.find((t) => t.id === id);
  }

  getFocusedTrack(): SY1TrackEngine {
    return this.tracks.find((t) => t.id === this.focusedTrackId) || this.tracks[0];
  }

  setFocusedTrack(id: string): void {
    if (!this.tracks.some((t) => t.id === id)) return;
    if (this.focusedTrackId === id) return;
    this.focusedTrackId = id;
    if (this.drumPreview?.track.id !== id && this.sharedDrumPreview?.id !== id && !this.nativeSession?.previewing(id)) this.stopDrumPreview();
    this.notify();
    this.notifyKeys();
  }

  addTrack(presetId?: string): SY1TrackEngine | null {
    if (this.tracks.length >= STUDIO_MAX_TRACKS) return null;
    const idx = this.nextTrackIndex();
    const track = this.createTrackInstance(idx, presetId || DEFAULT_TRACK_PRESETS[(idx - 1) % DEFAULT_TRACK_PRESETS.length], false);
    this.tracks.push(track);
    if (this.recording) track.beginRegionTake(this.getTotalTicks());
    this.recomputeAudibility();
    const ctx = getAudioCtxIfAny();
    if (ctx && this.masterBus && this.masterBus.ctx === ctx) {
      void track.attachAudio(ctx, this.masterBus.sum);
    }
    this.rememberTrackStructure({
      seq: nextHistorySeq(), op: "add", index: this.tracks.length - 1,
      track: this.trackSnapshot(track), focused: this.focusedTrackId
    });
    this.notify();
    return track;
  }

  /** The next free `track-N`. Monotonic: a deleted track's ID is never
   * handed out again, even when it was the highest, because retained
   * history and preserved edits still refer to it. */
  private nextTrackIndex(): number {
    for (const track of this.tracks) {
      const match = /^track-(\d+)$/.exec(track.id);
      if (match) this.trackSequence = Math.max(this.trackSequence, Number(match[1]));
    }
    return ++this.trackSequence;
  }

  /** A freshly created or loaded project seeds the sequence from its own IDs,
   * since its histories start empty. */
  private resetTrackSequence(): void {
    this.trackSequence = 0;
    for (const track of this.tracks) {
      const match = /^track-(\d+)$/.exec(track.id);
      if (match) this.trackSequence = Math.max(this.trackSequence, Number(match[1]));
    }
  }

  /** Delete one track with its regions, mixer state and instrument settings.
   * The last required track is never deleted, and Undo restores everything. */
  removeTrack(id: string): void {
    if (this.recording || this.preparingRecord) throw Error("Stop recording before deleting a track.");
    if (this.nativeLiveTake) throw Error("Finish the native take before deleting a track.");
    if (this.sharedDrumTake) throw Error("Finish the shared drum take before deleting a track.");
    if (this.tracks.length <= 1) throw Error("Keep at least one track.");
    const index = this.tracks.findIndex(t => t.id === id);
    if (index < 0) return;
    const focused = this.focusedTrackId;
    const removed = this.detachTrackAt(index);
    if (!removed) return;
    this.rememberTrackStructure({
      seq: nextHistorySeq(), op: "remove", index, track: removed, focused
    });
    this.notify();
    this.notifyKeys();
  }

  private rememberTrackStructure(edit: Omit<TrackStructureEdit, "bytes">): void {
    this.regions.invalidateFuture();
    const bytes = trackSnapshotBytes(edit.track);
    // One oversized structural edit is applied but never retained.
    if (bytes > STUDIO_TRACK_HISTORY_MEMORY_BUDGET) {
      this.structuralFuture = [];
      return;
    }
    this.structuralHistory.push({ ...edit, bytes });
    this.structuralFuture = [];
    while (this.structuralHistory.length > STUDIO_TRACK_HISTORY_LIMIT) this.structuralHistory.shift();
    const total = () => [...this.structuralHistory, ...this.structuralFuture].reduce((n, entry) => n + entry.bytes, 0);
    while (total() > STUDIO_TRACK_HISTORY_MEMORY_BUDGET && this.structuralHistory.length) this.structuralHistory.shift();
  }

  /** Snapshot one track in the same shape a saved project uses. */
  private trackSnapshot(track: SY1TrackEngine): StudioProjectTrackData {
    track.ensureEventsSorted();
    const regions = track.getRegions(this.getTotalTicks());
    return {
      id: track.id,
      name: track.name,
      machineId: track.machineId,
      presetId: track.presetId,
      presetName: track.presetName,
      patch: { ...track.patch },
      volume: track.volume,
      pan: track.pan,
      mute: track.mute,
      solo: track.solo,
      armed: track.armed,
      midiChannel: track.midiChannel,
      ...(track.freezeMode ? { freezeMode: track.freezeMode } : {}),
      events: regions.length ? flattenRegions(regions) : [],
      regions: regions.map(cloneRegion)
    };
  }

  /** Remove one track from the live engine and retire its audio graph.
   * Everything kept for Undo is captured first, so nothing here is lossy. */
  private detachTrackAt(index: number): StudioProjectTrackData | null {
    const track = this.tracks[index];
    if (!track) return null;
    const snapshot = this.trackSnapshot(track);
    if (this.drumPreview?.track.id === track.id || this.sharedDrumPreview?.id === track.id) this.stopDrumPreview();
    this.finiteScoreTracks.delete(track.id);
    this.finiteDrumCursors.delete(track.id);
    this.liveDrums.delete(track.id);
    this.playbackOpenNotes.delete(track.id);
    this.playbackSustainDown.delete(track.id);
    for (const [midi, owners] of this.liveHeldTracksByMidi) {
      owners.delete(track.id);
      if (!owners.size) this.liveHeldTracksByMidi.delete(midi);
    }
    this.tracks.splice(index, 1);
    this.regions.dropTrack(track.id);
    track.cancelFiniteScore();
    track.dispose();
    if (this.focusedTrackId === track.id) {
      this.focusedTrackId = this.tracks[Math.min(index, this.tracks.length - 1)].id;
    }
    this.recomputeAudibility();
    return snapshot;
  }

  /** Rebuild a removed track from its own snapshot at its original position. */
  private restoreTrack(data: StudioProjectTrackData, index: number): SY1TrackEngine {
    const track = new SY1TrackEngine({
      id: data.id,
      name: data.name,
      machineId: data.machineId || "sy1",
      presetId: data.presetId,
      volume: data.volume,
      pan: data.pan,
      midiChannel: data.midiChannel
    });
    track.loadPatchSnapshot({ ...data.patch }, data.presetId, data.presetName, data.machineId || "sy1");
    track.mute = data.mute;
    track.solo = data.solo;
    track.armed = data.armed;
    track.freezeMode = data.freezeMode;
    if (data.regions) track.setRegions(data.regions, data.events);
    else track.setEvents(data.events);
    track.syncTempo(this.bpm);
    track.onChange(() => this.notify());
    this.tracks.splice(Math.max(0, Math.min(index, this.tracks.length)), 0, track);
    const ctx = getAudioCtxIfAny();
    // A frozen track keeps its captured source; only a live track owns a graph.
    if (ctx && this.masterBus && this.masterBus.ctx === ctx && track.freezeMode !== "frozen") {
      void track.attachAudio(ctx, this.masterBus.sum);
    }
    this.recomputeAudibility();
    return track;
  }

  canUndoEdit(): boolean {
    return this.regions.canUndo() || this.structuralHistory.length > 0;
  }

  canRedoEdit(): boolean {
    return this.regions.canRedo() || this.structuralFuture.length > 0;
  }

  /** How many track creations and deletions the Undo history still holds. */
  getTrackHistorySize(): number {
    return this.structuralHistory.length + this.structuralFuture.length;
  }

  /** Memory the Undo history retains right now: track structure plus MIDI. */
  getUndoRetainedBytes(): number {
    const structure = [...this.structuralHistory, ...this.structuralFuture]
      .reduce((n, entry) => n + entry.bytes, 0);
    return this.regions.retainedMemoryBytes() + structure;
  }

  /** Undo the newest edit, whether it changed a track or its MIDI. */
  undoEdit(): boolean {
    if (this.recording || this.preparingRecord) throw Error("Stop recording before undo.");
    const structural = this.structuralHistory.at(-1);
    if (structural && (!this.regions.canUndo() || structural.seq > this.regions.lastSeq())) {
      this.structuralHistory.pop();
      if (structural.op === "remove") {
        this.restoreTrack(structural.track, structural.index);
        if (this.tracks.some(t => t.id === structural.focused)) this.focusedTrackId = structural.focused;
      } else {
        this.detachTrackAt(this.tracks.findIndex(t => t.id === structural.track.id));
      }
      this.structuralFuture.push(structural);
      this.notify();
      this.notifyKeys();
      return true;
    }
    if (!this.regions.canUndo()) return false;
    this.regions.undo();
    return true;
  }

  /** Redo the edit that Undo just took back. */
  redoEdit(): boolean {
    if (this.recording || this.preparingRecord) throw Error("Stop recording before redo.");
    // Redo replays undone edits chronologically: the lower sequence first,
    // across the track structure and the MIDI history.
    const structural = this.structuralFuture.at(-1);
    const regionRedo = this.regions.canRedo();
    if (structural && (!regionRedo || structural.seq < this.regions.lastRedoSeq())) {
      this.structuralFuture.pop();
      if (structural.op === "remove") {
        this.detachTrackAt(this.tracks.findIndex(t => t.id === structural.track.id));
      } else {
        this.restoreTrack(structural.track, structural.index);
        if (this.tracks.some(t => t.id === structural.focused)) this.focusedTrackId = structural.focused;
      }
      this.structuralHistory.push(structural);
      this.notify();
      this.notifyKeys();
      return true;
    }
    if (!this.regions.canRedo()) return false;
    this.regions.redo();
    return true;
  }

  private recomputeAudibility(): void {
    const anySolo = this.tracks.some((t) => t.solo);
    for (const t of this.tracks) {
      const audible = anySolo ? t.solo : !t.mute;
      t.setAudible(audible);
    }
  }

  setTrackMute(id: string, mute: boolean): void {
    const t = this.getTrack(id);
    if (!t) return;
    t.mute = !!mute;
    this.recomputeAudibility();
    this.notify();
  }

  setTrackSolo(id: string, solo: boolean): void {
    const t = this.getTrack(id);
    if (!t) return;
    t.solo = !!solo;
    this.recomputeAudibility();
    this.notify();
  }

  getTrackFrozen(id: string): boolean {
    return this.getTrack(id)?.freezeMode === "frozen";
  }

  setTrackFrozen(id: string, frozen: boolean): void {
    const track = this.getTrack(id);
    if (!track) throw Error("Track unavailable");
    if (this.recording || this.preparingRecord) throw Error("Stop recording before changing Freeze.");
    if (frozen && (track.armed || track.midiChannel)) throw Error("Disarm the track and clear its MIDI route before freezing.");
    if (!frozen) {
      const focus = this.getFocusedTrack();
      const others = this.tracks.filter(t => t !== track &&
        (t.armed || t.midiChannel || t.freezeMode === "live" || (t === focus && t.freezeMode !== "frozen")));
      const limit = this.sharedTransportActive() ? MAX_WEB_LIVE : 4;
      if (others.length >= limit) throw Error("Live instrument capacity reached. Freeze another track first.");
    }
    track.freezeMode = frozen ? "frozen" : "live";
    this.notify();
  }

  setTrackArmed(id: string, armed: boolean): void {
    const t = this.getTrack(id);
    if (!t) return;
    t.armed = !!armed;
    if (t.armed && t.freezeMode === "frozen") t.freezeMode = "live";
    if(this.recording&&t.armed)this.fallbackRecordingScores();
    this.notify();
  }

  setTrackVolume(id: string, vol: number): void {
    const t = this.getTrack(id);
    if (!t) return;
    t.setVolume(vol);
  }

  setTrackPan(id: string, pan: number): void {
    const t = this.getTrack(id);
    if (!t) return;
    t.setPan(pan);
  }

  setTrackMidiChannel(id: string, channel: number): void {
    const t = this.getTrack(id);
    if (!t) return;
    t.midiChannel = Math.max(0, Math.min(16, Math.round(channel)));
    if (t.midiChannel && t.freezeMode === "frozen") t.freezeMode = "live";
    this.notify();
  }

  setTrackPreset(id: string, presetId: string): void {
    if(this.finiteScoreTracks.has(id)||this.finiteDrumCursors.has(id))this.refreshRegionPlayback([id]);
    const t = this.getTrack(id);
    if (!t) return;
    this.playbackOpenNotes.get(id)?.clear();
    this.playbackSustainDown.delete(id);
    if(!this.nativeSession)this.releaseTrackInput(t);
    t.applyPreset(presetId);
  }

  setTrackMachinePreset(id: string, machineId: string, presetId: string): void {
    if(this.finiteScoreTracks.has(id)||this.finiteDrumCursors.has(id))this.refreshRegionPlayback([id]);
    const t = this.getTrack(id);
    if (!t) return;
    if (this.liveDrums.has(id) && t.machineId !== machineId) this.liveDrums.delete(id);
    this.playbackOpenNotes.get(id)?.clear();
    this.playbackSustainDown.delete(id);
    if(!this.nativeSession)this.releaseTrackInput(t);
    t.applyMachinePreset(machineId, presetId);
  }

  setTrackMachine(id: string, machineId: string): void {
    const t = this.getTrack(id);
    if (!t) return;
    const m = getStudioMachineDef(machineId);
    const defaultPreset = m.presets[0]?.id || "init";
    this.setTrackMachinePreset(id, m.id, defaultPreset);
  }

  setTrackParam(id: string, key: string, value: any): void {
    const t = this.getTrack(id);
    if (!t) return;
    t.setParam(key, value);
  }

  replaceTrackNotes(id: string, spans: StudioNoteSpan[], wholeTrack=false): void {
    const t = this.getTrack(id);
    if (!t) return;
    if(wholeTrack)this.regions.editWholeTrackNotes(id,spans);
    else this.regions.editNotes(id, spans);
  }

  quantizeTrackNotes(id: string, gridTicks: number, selectedIndices?: Iterable<number>, wholeTrack=false): number {
    const t = this.getTrack(id);
    if (!t) return 0;
    const selected = selectedIndices ? new Set(selectedIndices) : null;
    const limit = Math.max(1, wholeTrack?this.getTotalTicks():this.regions.editorLength(id));
    const spans = wholeTrack?this.regions.wholeTrackNotes(id):this.regions.editorNotes(id);
    const grid = Math.max(1, Math.round(gridTicks));
    const maxStart = Math.max(0, Math.floor((limit - 1) / grid) * grid);
    let changed = 0;
    const next = spans.map((span, index) => {
      if (selected !== null && !selected.has(index)) return span;
      const startTick = Math.max(0, Math.min(maxStart, Math.round(span.startTick / grid) * grid));
      const dur = Math.max(1, span.endTick - span.startTick);
      const endTick = Math.min(limit, startTick + dur);
      if (startTick !== span.startTick || endTick !== span.endTick) changed++;
      return { ...span, startTick, endTick };
    });
    if(changed)this.replaceTrackNotes(id,next,wholeTrack);
    return changed;
  }

  clearTrackClip(id: string): void {
    if (!this.getTrack(id)) return;
    this.regions.clearTrack(id);
  }

  // ------------------------------------------------------------- transport ----
  setBars(bars: number): void {
    if(this.sharedDrumRecordOrigin!==null)return;
    this.fallbackFiniteScores();
    const next = Math.max(STUDIO_MIN_BARS, Math.min(STUDIO_MAX_BARS, Math.round(Number(bars) || 8)));
    if (next === this.bars) return;
    const prevLoopWasFull = this.loopStartBar === 1 && this.loopEndBar === this.bars;
    this.bars = next;
    if (prevLoopWasFull || this.loopEndBar > next) {
      this.loopEndBar = next;
    }
    if (this.loopStartBar > this.loopEndBar) {
      this.loopStartBar = 1;
    }
    if (this.playheadTick >= this.getTotalTicks()) {
      this.playheadTick = 0;
    }
    this.notify();
  }

  setLoopEnabled(on: boolean): void {
    if(this.sharedDrumRecordOrigin!==null)return;
    this.fallbackFiniteScores();
    this.loopEnabled = !!on;
    this.notify();
  }

  setLoopRange(startBar: number, endBar: number): void {
    if(this.sharedDrumRecordOrigin!==null)return;
    this.fallbackFiniteScores();
    const s = Math.max(1, Math.min(this.bars, Math.round(startBar)));
    const e = Math.max(s, Math.min(this.bars, Math.round(endBar)));
    this.loopStartBar = s;
    this.loopEndBar = e;
    this.notify();
  }

  setBpm(nextBpm: number): void {
    const clamped = Math.max(40, Math.min(240, Math.round(nextBpm)));
    if(this.sharedDrumRecordOrigin!==null&&this.sharedTransport&&this.recording){
      if(clamped===this.bpm)return;
      const transport=this.sharedTransport;
      void transport.retimeDrumTake(clamped).then(position=>{
        if(this.sharedTransport!==transport||!this.recording)return;
        this.captureSharedDrumPosition(position);
        this.sharedDrumTake?.setTickPerSample(clamped*STUDIO_PPQ/(60*transport.output.context.sampleRate));
        this.bpm=this.anchorBpm=clamped;
        for(const track of this.tracks)track.syncTempo(clamped);
        this.metronome.cancel();
        this.notify();
      }).catch(reason=>window.dispatchEvent(new CustomEvent("sy1-studio-take-error",{detail:reason instanceof Error?reason.message:String(reason)})));
      return;
    }
    if (this.isolatedTempo) {
      this.handleTempoChange(clamped);
    } else {
      setTempo(clamped);
      // Ensure local state updates even if tempo.ts already held the same number
      if (this.bpm !== getTempo()) this.handleTempoChange(getTempo());
    }
  }

  getBpm(): number {
    return this.bpm;
  }

  /** Project-local tap tempo (never alters standalone SY-1 tempo in localStorage). */
  tapBpm(nowMs: number = performance.now()): void {
    this.tapTimes = this.tapTimes.filter((t) => nowMs - t < 2000);
    this.tapTimes.push(nowMs);
    if (this.tapTimes.length >= 2) {
      let sum = 0;
      for (let i = 1; i < this.tapTimes.length; i++) {
        sum += this.tapTimes[i] - this.tapTimes[i - 1];
      }
      const avg = sum / (this.tapTimes.length - 1);
      if (avg > 0) this.setBpm(60000 / avg);
    }
    if (this.tapTimes.length > 6) this.tapTimes.shift();
  }

  private handleTempoChange(nextBpm: number): void {
    if(this.nativeSession){if(nextBpm>0){this.bpm=nextBpm;this.anchorBpm=nextBpm;for(const t of this.tracks)t.syncTempo(nextBpm);this.notify();}return;}
    if (!(nextBpm > 0)) return;
    if(nextBpm!==this.bpm)this.fallbackFiniteScores();
    const now = this.nowAudioTime();
    const preview = this.drumPreview;
    if (preview) {
      const tick=this.getDrumPreviewTick(now);
      // Invalidate only future hits, retaining sounding tails and musical phase.
      // Cancel reverse dispatch order for reversible hi-hat choke scheduling.
      const redo: typeof preview.scheduled=[];
      for(let i=preview.scheduled.length-1;i>=0;i--){
        const hit=preview.scheduled[i];
        if(hit.at>now && (hit.handle?.cancel() ?? !!this.clockNowOverride))redo.push(hit);
      }
      preview.scheduled=[];
      preview.anchorTick=tick;
      preview.anchorTime=Math.max(now,preview.anchorTime);
      preview.voice.syncTempo(nextBpm);
      for(const hit of redo.reverse()){
        const at=preview.anchorTime+(hit.tick-tick)*this.secondsPerTick(nextBpm);
        this.dispatchPreviewHit(preview,hit,at);
      }
    }
    this.metronome.cancel();
    // Rescale the future audio-time offsets against the old/new tempo ratio.
    // Tick identities stay unchanged even when the lookahead crosses a loop.
    if(this.playing){
      const anchor = this.countInEnd!==null && now<this.countInEnd
        ? now : this.pendingLoopWrap ? now : Math.max(now,this.anchorAudioTime);
      this.retimeTransportDrums(now, anchor, this.bpm/nextBpm);
    }
    if (this.countInEnd !== null && this.countInStart !== null && now < this.countInEnd) {
      const remaining = (this.countInEnd - now) * this.bpm / 60;
      this.countInEnd = now + remaining * 60 / nextBpm;
      this.countInStart = this.countInEnd - 4 * 60 / nextBpm;
      this.anchorAudioTime = this.countInEnd;
      for (const track of this.tracks) track.liveArpeggiator.realignUnstarted(this.anchorAudioTime);
      if (this.recording && this.recordingStartAt !== null && now < this.recordingStartAt) {
        this.recordingStartAt = this.countInEnd;
        if(this.recorder)this.recorder.startAt=this.recordingStartAt;
      }
      this.cursorAudioTime = this.countInEnd;
      this.anchorBpm = nextBpm;
      this.bpm = nextBpm;
      for (const t of this.tracks) t.syncTempo(nextBpm);
      this.notify(); return;
    }
    if (this.playing) {
      const curTick = this.getCurrentTick(now);
      const wrap = this.pendingLoopWrap;
      const secPerTick = this.secondsPerTick(nextBpm);
      this.anchorBpm = nextBpm;
      if (wrap && now < wrap.at) {
        // The scheduler has already visited the next loop, but the listener
        // is still on the previous pass. Preserve both sides of the seam.
        const seamAt = now + (wrap.end - curTick) * secPerTick;
        this.pendingLoopWrap = { ...wrap, at: seamAt };
        this.anchorAudioTime = seamAt;
        this.anchorTick = wrap.start;
        this.cursorAudioTime = seamAt + (this.cursorTick - wrap.start) * secPerTick;
      } else {
        this.finishRecordingLoopBoundary(now);
        const anchor = Math.max(now, this.anchorAudioTime);
        this.anchorAudioTime = anchor;
        this.anchorTick = curTick;
        const deltaTicks = this.cursorTick - curTick;
        if (deltaTicks >= 0) {
          this.cursorAudioTime = anchor + deltaTicks * secPerTick;
        } else {
          this.cursorAudioTime = anchor;
          this.cursorTick = curTick;
        }
      }
    } else {
      this.anchorBpm = nextBpm;
    }
    this.bpm = nextBpm;
    for (const t of this.tracks) t.syncTempo(nextBpm);
    this.notify();
  }

  seekToTick(tick: number): void {
    if(this.sharedTransport){
      if (!this.recording && !this.sharedPreparing) void this.sharedTransport.seek(Math.max(0, Math.min(this.getTotalTicks() - 1, Math.round(tick))))
        .then(next => { if (next !== null) { this.playheadTick = next; this.notify(); } })
        .catch(reason => this.sharedError(reason));
      return;
    }
    if(this.nativeSession){try{this.nativeSession.seek(tick);}catch(e){this.nativeSession.error(e);}return;}
    if (this.recording) return;
    for(const id of this.finiteScoreTracks)this.getTrack(id)?.cancelFiniteScore();
    this.finiteScoreTracks.clear();
    this.finiteDrumCursors.clear();
    this.cancelTransportDrums();
    this.pendingDrumCapture = [];
    this.pendingLoopWrap = null;
    this.metronome.cancel();
    this.countInStart = this.countInEnd = null;
    for (const sequence of this.liveDrums.values()) sequence.reset();
    const clamped = Math.max(0, Math.min(this.getTotalTicks() - 1, Math.round(tick)));
    this.playheadTick = clamped;
    if (this.playing) {
      const now = this.nowAudioTime();
      const seekLead = !this.clockNowOverride ? SEEK_PLAY_LEAD_SEC : 0;
      const startAt = now + seekLead;
      this.releasePlaybackNotes(now);
      this.anchorAudioTime = startAt;
      this.anchorTick = clamped;
      this.anchorBpm = this.bpm;
      this.cursorAudioTime = startAt;
      this.cursorTick = clamped;
    }
    this.notify();
  }

  seekToBar(bar1Indexed: number): void {
    const b = Math.max(1, Math.min(this.bars, Math.round(bar1Indexed)));
    this.seekToTick((b - 1) * STUDIO_TICKS_PER_BAR);
  }

  async play(countInSeconds = 0, approved?: TransportDecision): Promise<void> {
    if (this.sharedTransportActive()) return this.playShared(countInSeconds, approved);
    if(this.nativeSession){try{if(countInSeconds)throw Error("Native count-in unavailable");this.nativeSession.play();}catch(e){this.nativeSession.error(e);}return;}
    if (this.preparingFiniteScores) return;
    // One decision per gesture: a Record start passes its own decision in
    // rather than asking the machine for a second, conflicting intent.
    const decision = approved ?? this.transportState.request("play", { tick: this.playheadTick });
    if (decision.refusal || !decision.actions.includes("prepare")) return;
    const epoch = decision.state.epoch;
    this.stopDrumPreview();
    if (decision.actions.includes("unlock-audio") && !this.clockNowOverride) {
      await this.ensureAudio();
    }
    if (epoch !== this.transportEpoch || this.playing) return;
    this.stopDrumPreview();
    if (this.playheadTick >= this.getTotalTicks()) {
      this.playheadTick = 0;
    }
    let now = this.nowAudioTime();
    let startLead = countInSeconds > 0 ? countInSeconds : (!this.clockNowOverride ? PLAY_START_LEAD_SEC : 0);
    this.finiteScoreTracks.clear();
    this.finiteDrumCursors.clear();
    this.finiteDrumStats={queued:0,missed:0,maxQueued:0};
    const ctx=this.masterBus?.ctx;
    if(this.finiteScoreExperiment&&!this.clockNowOverride&&(!this.loopEnabled||this.getLoopStartTick()===0)&&
      (!this.preparingRecord||this.recording)&&!this.dispatchObserver&&countInSeconds===0&&this.playheadTick===0&&ctx){
      this.preparingFiniteScores=true;
      const bpm=this.bpm,total=this.getTotalTicks(),repeat=this.loopEnabled,recording=this.recording;
      const scoreTicks=repeat?this.getLoopEndTick():total;
      const startFrame=Math.ceil((now+.35)*ctx.sampleRate);
      const candidates=this.tracks.filter(t=>t.canUseFiniteScore()&&(!recording||!t.armed));
      const snapshots=candidates.map(t=>({t,events:t.events,patch:JSON.stringify(t.patch)}));
      try{
        const ready=await Promise.all(candidates.map(t=>t.prepareFiniteScore(startFrame,this.secondsPerTick(bpm)*ctx.sampleRate,scoreTicks,repeat)));
        now=this.nowAudioTime();
        if(epoch!==this.transportEpoch||this.playing){candidates.forEach(t=>t.cancelFiniteScore());return;}
        const valid=this.loopEnabled===repeat&&(!repeat||(this.getLoopStartTick()===0&&this.getLoopEndTick()===scoreTicks))&&this.recording===recording&&(!this.preparingRecord||recording)&&!this.dispatchObserver&&
          this.bpm===bpm&&this.playheadTick===0&&this.getTotalTicks()===total&&startFrame/ctx.sampleRate-now>.06;
        for(let i=0;i<candidates.length;i++){
          const t=candidates[i],snap=snapshots[i];
          if(valid&&ready[i]&&this.tracks.includes(t)&&(!recording||!t.armed)&&snap.events===t.events&&snap.patch===JSON.stringify(t.patch)&&t.armFiniteScore())this.finiteScoreTracks.add(t.id);
          else t.cancelFiniteScore();
        }
        if(valid){
          for(const t of this.tracks){
            if((!recording||!t.armed)&&this.canBufferFiniteDrum(t,repeat?scoreTicks:0))this.finiteDrumCursors.set(t.id,{tick:0,revision:t.getChangeRevision(),origin:startFrame/ctx.sampleRate,period:repeat?scoreTicks:0});
          }
        }
        if(this.finiteScoreTracks.size||this.finiteDrumCursors.size)startLead=startFrame/ctx.sampleRate-now;
      }finally{this.preparingFiniteScores=false;}
    }
    const settled = this.transportState.settle(epoch, "ready");
    if (settled.refusal || !settled.actions.includes("start-clock")) return;
    this.anchorAudioTime = now + startLead;
    if (this.recording) {
      this.recordingStartAt = this.anchorAudioTime;
      if (this.recorder) this.recorder.startAt = this.recordingStartAt;
    }
    this.anchorTick = this.playheadTick;
    this.anchorBpm = this.bpm;
    this.cursorAudioTime = now + startLead;
    // Capture does not open during count-in; the machine opens it at the anchor.
    const countIn = settled.actions.includes("start-count-in");
    this.countInStart = countIn ? now : null;
    this.countInEnd = countIn ? now + countInSeconds : null;
    this.cursorTick = this.playheadTick;
    this.playbackOpenNotes.clear();
    this.playbackSustainDown.clear();

    this.stepScheduler(now);
    this.startSchedulerTimer();
    this.notify();
  }

  /** Instrument-page Record must capture the instrument the user is playing,
   * even when a different arrangement track was previously armed. */
  async recordInstrument(id: string): Promise<void> {
    const track = this.getTrack(id);
    if (!track) throw Error("Track unavailable");
    if (this.recording || this.preparingRecord) return;
    if (!track.armed) this.setTrackArmed(id, true);
    await this.record({ patternTrackId: track.isDrumTrack() ? id : undefined });
  }

  async record(options: { midiOnly?: boolean; patternTrackId?: string; onStart?: (at: number) => void } = {}): Promise<void> {
    if(this.nativeSession){try{
      if(options.onStart)throw Error("Native external start callbacks are not yet supported");
      if(this.recording||this.preparingRecord)return;
      let patternOverdubTrackId:string|undefined;
      if(options.patternTrackId){
        const target=this.getTrack(options.patternTrackId);
        if(!target?.isDrumTrack())throw Error("Choose a drum track");
        if(target.events.length||target.getRegions(this.getTotalTicks()).length){
          if(!target.events.length)throw Error("Clear the empty regions before recording a drum pattern");
          patternOverdubTrackId=target.id;
        }else this.setLiveDrumEnabled(target.id,true);
        this.setTrackArmed(target.id,true);
      } else if (!this.tracks.some(track => track.armed)) {
        this.setTrackArmed(this.getFocusedTrack().id, true);
      }
      this.nativeSession.record(patternOverdubTrackId,options.midiOnly??false);
    }catch(e){this.nativeSession.error(e);}return;}
    if (this.preparingFiniteScores) return;
    // The machine decides Record from rest, punch-in during playback, or a
    // refusal while another start or a closing take owns the transport.
    const recordDecision = this.transportState.request("record", {
      tick: this.playing
        ? this.playheadTick
        : Math.floor(this.playheadTick / STUDIO_TICKS_PER_BAR) * STUDIO_TICKS_PER_BAR,
      countInBeats: this.countInEnabled ? 4 : 0
    });
    if (recordDecision.refusal) return;
    const recordEpoch = recordDecision.state.epoch;
    this.recordedDrumHits.clear();
    this.patternOverdub.clear();
    this.patternCapturedEvents = new WeakSet();
    // Keep already scheduled live hits so punch-in captures those that sound
    // after the recording boundary, not just hits scheduled after Record.
    this.clearSharedStandby();
    const shared = this.sharedTransportActive();
    this.sharedCaptureMix = shared && !options.midiOnly;
    const patternTrackId = options.patternTrackId ?? this.drumPreview?.track.id ?? this.sharedDrumPreview?.id;
    this.stopDrumPreview();
    this.sharedDrumRecordOrigin=null;
    this.sharedDrumTake=null;
    try {
      const explicit=patternTrackId?this.getTrack(patternTrackId):undefined;
      const armed=this.tracks.filter(t=>t.armed);
      const defaultTargets=armed.length?armed:[this.getFocusedTrack()];
      const drumTargets=shared&&!options.onStart?this.tracks.filter(t=>t.isDrumTrack()&&
        (t===explicit||(defaultTargets.includes(t)&&(this.liveDrums.has(t.id)||
          (!t.events.length&&!t.getRegions(this.getTotalTicks()).length))))):[];
      if(drumTargets.length){
        // Match the reference transport: a stopped Record starts at the
        // selected measure; a running punch-in never seeks or restarts Play.
        let tick=this.playing?this.playheadTick:Math.floor(this.playheadTick/STUDIO_TICKS_PER_BAR)*STUDIO_TICKS_PER_BAR;
        if(tick>=this.getTotalTicks())tick=0;
        if(this.loopEnabled&&(tick<this.getLoopStartTick()||tick>=this.getLoopEndTick()))tick=this.getLoopStartTick();
        if(!this.playing)this.playheadTick=tick;
        this.sharedDrumRecordOrigin=tick;
        for(const t of drumTargets){
          t.armed=true;
          if(t.freezeMode==="frozen")t.freezeMode="live";
          this.liveDrums.set(t.id,new LiveDrumSequence());
          this.patternOverdub.set(t.id,new Set());
        }
      }
      const epoch = this.transportEpoch;
      if(shared&&this.playing){
        await this.sharedTransport!.prepareArpCapture();
        if(epoch!==this.transportEpoch)return;
      }
      if (shared&&this.playing&&drumTargets.length) {
        // Keep the already playing score, including its exact chance draws.
        // For a new pattern, publish only future events in the active graph.
        // No replacement renderer or transport restart is allowed here.
        await this.sharedTransport!.prepareDrumPunchIn(drumTargets.map(t=>t.id),this.recordingMode==="replace");
        if(epoch!==this.transportEpoch)return;
      }
      if (!shared && !this.clockNowOverride) {
        await this.ensureAudio();
      }
      if (epoch !== this.transportEpoch) return;
      // Prepare the PCM recorder before establishing the MIDI capture boundary.
      if (!this.clockNowOverride && !options.midiOnly && (!shared || this.sharedTransport)) {
        const source = this.sharedTransport?.output;
        await this.prepareOptionalMixCapture(source?.context as AudioContext | undefined, source);
        if(epoch!==this.transportEpoch){await this.stopLiveMixRecorder();return;}
      }
      // Ensure at least one track is armed; if none armed, arm the focused track
      const instrumentTarget = patternTrackId ? this.getTrack(patternTrackId) : undefined;
      if (instrumentTarget?.isDrumTrack() && !options.onStart) instrumentTarget.armed = true;
      if (!this.tracks.some((t) => t.armed)) {
        this.getFocusedTrack().armed = true;
      }
      const total = this.getTotalTicks();
      // Explicit instrument Record plays the selected pattern even when the
      // track already has regions. Overdub keeps old notes and avoids collisions;
      // explicit Replace retains its existing replacement semantics.
      const focused = patternTrackId ? this.getTrack(patternTrackId) : undefined;
      if (!options.onStart && focused?.armed && focused.isDrumTrack()) {
        const existing = new Set<string>();
        if (this.recordingMode !== "replace") {
          for (const event of focused.events) {
            if(event.type==="noteOn") existing.add(event.tick+":"+event.midi);
          }
        }
        this.patternOverdub.set(focused.id,existing);
        if (!this.liveDrums.has(focused.id)) this.liveDrums.set(focused.id,new LiveDrumSequence());
      }
      for (const track of this.tracks) {
        track.beginRegionTake(total, track.armed ? this.recordingMode : "overdub");
      }
      this.recordingStartAt = this.playing
        ? Math.max(this.nowAudioTime(), this.pendingLoopWrap ? -Infinity : this.anchorAudioTime) : null;
      if(this.recorder)this.recorder.startAt=this.recordingStartAt;
      this.performanceCaptureTimes = new WeakMap();
      this.pendingRecordingStart = options.onStart ?? null;
      this.liveRecordedOpenNotes.clear();
      this.sharedArpOpen.clear();
      if(shared&&this.sharedTransport){
        this.sharedRecordingCycle=this.sharedTransport.position.cycle;
        this.sharedTransport.setCapture(true);
      }
      // Only recording targets return to the existing capture/overdub path.
      // Backing tracks retain their audio-clock scores during punch-in.
      if(this.playing)this.fallbackRecordingScores();

      if (!this.playing) {
        // Record from rest performs the start of the run it already owns.
        await this.play(this.countInEnabled ? 4 * 60 / this.bpm : 0, recordDecision);
      } else {
        if(shared&&drumTargets.length){
          const transport=this.sharedTransport!;
          const position=await transport.confirmPosition();
          if(epoch!==this.transportEpoch)return;
          this.recordingStartAt=position.frame/transport.output.context.sampleRate;
          if(this.recorder)this.recorder.startAt=this.recordingStartAt;
          this.sharedDrumTake=transport.createDrumTake(position,drumTargets.map(t=>t.id));
        }
        this.dispatchRecordingStart(this.nowAudioTime());
        this.notify();
      }
    } catch(reason) {
      if(shared){
        // Failed preparation must never stop a still-playing backing score.
        if(this.playing&&!this.recording){
          this.sharedDrumRecordOrigin=null;
          window.dispatchEvent(new CustomEvent("sy1-studio-take-error",{detail:reason instanceof Error?reason.message:String(reason)}));
        }else this.sharedError(reason);
      }
      else throw reason;
    } finally {
      // A preparation that never reached the clock must not leave the machine
      // claiming a run; a start that took over settled it already.
      if (this.transportState.getState().phase === "preparing") this.transportState.settle(recordEpoch, "failed");
      if(!this.recording){this.sharedDrumTake=null;this.sharedDrumRecordOrigin=null;}
    }
  }

  async togglePlayback(): Promise<void> {
    // A running clock pauses. Everything else, including a Play behind a Stop
    // receipt, goes through the machine, which owns that decision.
    if (this.transportState.isRunning()) return this.pause();
    return this.play();
  }

  /** Pause retains the current musical position; explicit Stop keeps its rewind behavior. */
  async pause(): Promise<void> { await this.stop(true); }

  async stop(preservePosition = false): Promise<void> {
    const shared = this.sharedTransport;
    // Capture the run before the machine leaves it: the take, the position rule
    // and the parked graph are decided from this one snapshot.
    const run = {
      wasPlaying: this.playing,
      wasRecording: this.recording,
      preparing: this.sharedPreparing || this.preparingRecord,
      // The running position must be read while the machine still owns it: a
      // paused run keeps it, and a rewound one discards it.
      tick: this.playing ? Math.round(this.getCurrentTick(this.nowAudioTime())) : this.playheadTick
    };
    this.transportState.request(preservePosition ? "pause" : "stop");
    if (this.sharedStopping) {
      // A receipt is already closing this take. The newer Stop invalidated the
      // Play queued behind it, and the outgoing receipt keeps finalizing.
      return this.sharedStopping;
    }
    if(shared||run.preparing||!this.active)this.clearSharedStandby();
    if (!shared) return this.finishStop(preservePosition, undefined, run);
    this.sharedStopping = this.finishStop(preservePosition, shared, run).finally(() => {
      this.sharedStopping = null;this.scheduleSharedStandby();
    });
    return this.sharedStopping;
  }

  /** Continue a Play the machine accepted while this take receipt was closing. */
  private continueAcceptedPlay(decision: TransportDecision): void {
    if (this.sharedTransportActive()) void this.playShared(0, decision);
    else void this.play(0, decision);
  }

  private async finishStop(
    preservePosition: boolean,
    shared?: SharedStudioTransport,
    run: { wasPlaying: boolean; wasRecording: boolean; preparing: boolean; tick: number } = {
      wasPlaying: this.playing,
      wasRecording: this.recording,
      preparing: false,
      tick: this.playheadTick
    }
  ): Promise<void> {
    if(this.nativeSession){try{this.nativeSession.stop(preservePosition);if(!preservePosition&&!run.wasRecording){this.liveDrums.clear();this.notify();}}catch(e){this.nativeSession.error(e);}return;}
    const position = shared && !run.preparing ? await shared.pause() : null;
    const stopAt = position ? position.frame / shared!.output.context.sampleRate : this.nowAudioTime();
    if (shared) {
      const confirmed=position??shared.position;
      this.captureSharedDrumPosition(confirmed,run.wasRecording);
      this.playheadTick = Math.round(confirmed.beat * STUDIO_PPQ);
    }
    this.sharedDrumTake=null;
    this.sharedDrumRecordOrigin=null;
    this.stopDrumPreview();
    this.flushDrumCapture(this.nowAudioTime(), true);
    this.cancelTransportDrums();
    if (!preservePosition || run.wasRecording) this.liveDrums.clear();
    else for (const sequence of this.liveDrums.values()) sequence.reset();
    this.pendingDrumCapture = []; this.recordedDrumHits.clear();
    this.patternOverdub.clear();
    this.patternCapturedEvents = new WeakSet();
    this.stopLiveArpTimer();
    for (const track of this.tracks) track.liveArpeggiator.stop();
    this.pendingRecordingStart = null;
    this.recordingStartAt = null;
    this.performanceCaptureTimes = new WeakMap();
    this.finishRecordingLoopBoundary(this.nowAudioTime());
    this.metronome.cancel();
    this.countInStart = this.countInEnd = null;
    const { wasPlaying, wasRecording } = run;

    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }

    // The shared renderer acknowledges the actual pause boundary after the
    // initial command. A cached UI tick can precede already captured notes.
    const stopTick = shared ? this.playheadTick : (wasPlaying ? run.tick : this.playheadTick);

    if (wasRecording) {
      this.closeLiveRecordedNotes(stopTick);
      this.sharedArpOpen.clear();
      const previous = new Map<string, MidiRegion[]>();
      for (const track of this.tracks) {
        const regions = track.finishRegionTake(this.getTotalTicks());
        if (regions) previous.set(track.id, regions);
      }
      this.regions.registerTake(previous);
    }

    this.sharedTransport = null;
    this.pendingLoopWrap = null;
    this.playheadTick = preservePosition ? stopTick : 0;
    this.anchorTick = this.playheadTick;
    this.cursorTick = this.playheadTick;
    this.releasePlaybackNotes(0);
    this.allNotesOff();
    if(shared){
      let retained=false;
      if(position&&!wasRecording&&this.active&&!run.preparing&&shared.output.context.state==="running"){
        try{retained=await shared.parkForReuse(this.playheadTick);}catch{}
      }
      if(retained&&this.active){
        this.sharedStandby={transport:shared,ready:true,context:shared.output.context as AudioContext,pending:Promise.resolve()};
      }else shared.dispose();
    }

    if (wasPlaying || wasRecording) {
      this.notify();
      this.notifyKeys();
    }
    if (wasRecording) {
      try { await this.stopLiveMixRecorder(stopAt); }
      finally {
        // Close the take receipt. A Play the machine accepted while it was
        // closing continues here, already unlocked inside that gesture.
        const closed = this.transportState.settle(this.transportEpoch, "ready");
        this.notify();
        if (closed.actions.includes("prepare")) this.continueAcceptedPlay(closed);
      }
    }
    // A non-recording Stop already transitioned to stopped. Settling the current
    // epoch here would consume a newer Play that is waiting for this graph receipt.
  }

  /** Window/keyboard focus loss is not a transport Stop or a MIDI panic.
   * Only release input notes that still have an owner. */
  releaseKeyboardNotes(notes: readonly number[]): void {
    for(const midi of new Set(notes))if(this.liveHeldTracksByMidi.get(midi)?.size)this.liveNoteOff(midi);
    this.notifyKeys();
  }

  private releaseTrackInput(track:SY1TrackEngine):void {
    const shared=!!(this.sharedTransport||this.sharedDrumPreview);
    if(this.liveSustainOwners.delete(track.id)){
      if(shared)this.sharedMidi(track,0xb0,64,0);
      else track.setSustainPedal(false);
    }
    for(const [midi,owners] of this.liveHeldTracksByMidi){
      if(!owners.delete(track.id))continue;
      if(shared)this.sharedMidi(track,0x80,midi,0);
      else {
        if(!track.liveArpeggiator.noteOff(midi,track.patch))track.noteOff(midi);
        if(this.canCapturePerformanceAt(this.nowAudioTime())&&track.armed)
          this.recordNoteOff(track,midi,Math.round(this.getCurrentTick()));
      }
      if(!owners.size)this.liveHeldTracksByMidi.delete(midi);
    }
    this.notifyKeys();
  }

  allNotesOff(): void {
    this.liveSustainOwners.clear();
    const shared = this.sharedTransport ?? this.sharedDrumPreview?.transport;
    if(shared){shared.panic();this.liveHeldTracksByMidi.clear();this.notifyKeys();return;}
    if(this.nativeSession){try{this.nativeSession.panic();}catch(e){this.nativeSession.error(e);}this.notifyKeys();return;}
    this.finiteScoreTracks.clear();
    this.finiteDrumCursors.clear();
    this.playbackOpenNotes.clear();
    this.playbackSustainDown.clear();
    this.liveHeldTracksByMidi.clear();
    this.stopLiveArpTimer();
    for (const t of this.tracks) t.allNotesOff(0);
    this.notifyKeys();
  }

  // ------------------------------------------------------- lookahead engine ----
  private startSchedulerTimer(): void {
    if(this.nativeSession)return;
    if (this.schedulerTimer !== null || this.clockNowOverride) return;
    // Preview and arrangement are mutually exclusive modes of this one scheduler.
    this.schedulerTimer = setInterval(() => {
      if (!this.playing && !this.drumPreview) return;
      const started = performance.now();
      this.stepScheduler(this.nowAudioTime());
      this.schedulerStats.maxWorkMs = Math.max(this.schedulerStats.maxWorkMs, performance.now() - started);
    }, SCHEDULER_INTERVAL_MS);
  }

  /**
   * Advance the audio-clock lookahead scheduler up to `now + LOOKAHEAD_SEC`.
   * Public so deterministic tests can step exact clock timelines without timers.
   */
  stepScheduler(nowAudioTime: number): void {
    if(this.nativeSession || this.sharedTransport)return;
    // Releasing the count-in opens capture; nothing is captured before it.
    if (this.transportState.getState().phase === "countIn" &&
        this.countInEnd !== null && nowAudioTime >= this.countInEnd) {
      this.transportState.beginCapture();
    }
    if (!this.playing) { this.stepDrumPreview(nowAudioTime); return; }
    // A direct patch change, panic or engine swap may invalidate the opt-in path.
    const invalid=[...this.finiteScoreTracks].filter(id=>{const t=this.getTrack(id);return !t?.isFiniteScoreArmed()||!t.canUseFiniteScore()||(this.recording&&t.armed);});
    for(const [id,state] of this.finiteDrumCursors){
      const t=this.getTrack(id);
      if(!t||!t.isDrumTrack()||t.getChangeRevision()!==state.revision||(this.recording&&t.armed))invalid.push(id);
    }
    if(invalid.length){this.refreshRegionPlayback(invalid);return;}
    this.scheduledTransportDrums=this.scheduledTransportDrums.filter(h=>h.at>nowAudioTime);
    this.flushDrumCapture(nowAudioTime);
    this.finishRecordingLoopBoundary(nowAudioTime);
    this.metronome.schedule(this.masterBus?.ctx || null, nowAudioTime, this.anchorAudioTime, this.anchorTick / STUDIO_PPQ,
      this.bpm, this.clickEnabled, this.countInStart, this.countInEnd !== null && nowAudioTime < this.countInEnd ? this.countInEnd : null);
    this.dispatchRecordingStart(nowAudioTime);
    this.refillFiniteDrums(nowAudioTime);
    const windowEnd = nowAudioTime + LOOKAHEAD_SEC;
    if (this.cursorAudioTime > windowEnd) return;

    this.schedulerStats.calls++;
    const late = Math.max(0, nowAudioTime - this.cursorAudioTime);
    if (late > 0.005) {
      this.schedulerStats.underruns++;
      this.schedulerStats.maxLateMs = Math.max(this.schedulerStats.maxLateMs, late * 1000);
    }
    if (late > SCHEDULER_STALL_THRESHOLD_SEC) {
      this.schedulerStats.severeStalls++;
      const resyncTick = this.getCurrentTick(nowAudioTime);
      const elapsedTicks = late * this.ticksPerSecond(this.anchorBpm);
      const samePass = !this.pendingLoopWrap &&
        resyncTick >= this.cursorTick &&
        this.cursorTick + elapsedTicks < (this.loopEnabled ? this.getLoopEndTick() : this.getTotalTicks());
      if (samePass) {
        // Events already scheduled on the audio clock remain intact. Only
        // reconcile missed releases/controllers; never replay stale attacks.
        for (const track of this.tracks) {
          if(this.finiteScoreTracks.has(track.id)||this.finiteDrumCursors.has(track.id))continue;
          let open = this.playbackOpenNotes.get(track.id);
          if (!open) this.playbackOpenNotes.set(track.id, open = new Set<number>());
          const held = open;
          track.forEachEventInRange(this.cursorTick, resyncTick, ev => {
            if (ev.type === "noteOn") { this.schedulerStats.skippedNoteOns++; return; }
            if (ev.type === "noteOff" && !held.has(ev.midi)) return;
            this.dispatchEventToTrack(track, ev, nowAudioTime, held);
          });
        }
      } else {
        // An uncertain loop seam or arrangement end retains safe release.
        this.schedulerStats.seamRecoveries++;
        this.releasePlaybackNotes(nowAudioTime);
      }
      for (const sequence of this.liveDrums.values()) sequence.reset();
      this.anchorAudioTime = nowAudioTime;
      this.anchorTick = resyncTick;
      this.cursorAudioTime = nowAudioTime;
      this.cursorTick = resyncTick;
    }

    const secPerTick = this.secondsPerTick(this.anchorBpm);
    const ticksPerSec = this.ticksPerSecond(this.anchorBpm);
    const totalTicks = this.getTotalTicks();
    const loopStart = this.getLoopStartTick();
    const loopEnd = this.getLoopEndTick();

    let safety = 0;
    while (this.cursorAudioTime < windowEnd && safety++ < 32) {
      const remainingSec = windowEnd - this.cursorAudioTime;
      const segStartTick = this.cursorTick;
      const segStartAudio = this.cursorAudioTime;
      const segEndTickRaw = segStartTick + remainingSec * ticksPerSec;

      if (this.loopEnabled && segStartTick < loopEnd && segEndTickRaw >= loopEnd) {
        // Dispatch up to loopEnd (exclusive)
        this.scheduleSegment(segStartTick, loopEnd, segStartAudio, secPerTick);
        const loopEndAudio = segStartAudio + (loopEnd - segStartTick) * secPerTick;

        // Close any playback-held notes cleanly at the exact loop boundary
        this.releasePlaybackNotes(loopEndAudio);
        this.pendingLoopWrap = { at: loopEndAudio, end: loopEnd, start: loopStart };
        this.finishRecordingLoopBoundary(nowAudioTime);

        // Re-anchor cleanly at loopStart to prevent floating-point drift across infinite cycles
        this.anchorAudioTime = loopEndAudio;
        this.anchorTick = loopStart;
        this.cursorAudioTime = loopEndAudio;
        this.cursorTick = loopStart;
        for (const sequence of this.liveDrums.values()) sequence.reset();
        continue;
      }

      if (!this.loopEnabled && segEndTickRaw >= totalTicks) {
        this.scheduleSegment(segStartTick, totalTicks, segStartAudio, secPerTick);
        const endAudio = segStartAudio + (totalTicks - segStartTick) * secPerTick;
        this.releasePlaybackNotes(endAudio);
        this.cursorAudioTime = endAudio;
        this.cursorTick = totalTicks;
        if (nowAudioTime >= endAudio) {
          void this.stop();
        }
        break;
      }

      this.scheduleSegment(segStartTick, segEndTickRaw, segStartAudio, secPerTick);
      this.cursorAudioTime = windowEnd;
      this.cursorTick = segEndTickRaw;
    }
  }

  isDrumPreviewEnabled(id: string): boolean {
    return this.nativeSession?.previewing(id) ?? (this.drumPreview?.track.id === id || this.sharedDrumPreview?.id === id);
  }

  /** Preview has its own disposable voice graph, with no arrangement or recording dispatch. */
  startDrumPreview(id: string): void {
    if(this.nativeSession){this.nativeSession.startPreview(id);this.notify();return;}
    if (this.playing || this.recording || this.preparingRecord) throw new Error("Stop the transport before previewing a pattern.");
    const track = this.getTrack(id);
    if (!track?.isDrumTrack()) throw new Error("Choose a drum track.");
    this.stopDrumPreview();
    this.clearSharedStandby();
    if (this.sharedTransportActive()) {
      this.allNotesOff();
      unlockAudio();
      const context = getAudioCtx();
      if (!context) throw Error("AudioContext unavailable");
      const project = this.exportNativeDrumPreview(id);
      // Preview has its own transient one-track arrangement. It never writes
      // its synthesized pattern to the editable instrument's regions.
      const transport = new SharedStudioTransport(this, context, () => {}, reason => {
        if (this.sharedDrumPreview?.transport !== transport) return;
        this.stopDrumPreview();
        window.dispatchEvent(new CustomEvent("sy1-studio-take-error", {
          detail: reason instanceof Error ? reason.message : String(reason)
        }));
      }, project);
      const unsubscribe = track.onChange(() => {
        if (this.sharedDrumPreview?.transport === transport) this.startDrumPreview(id);
      });
      this.sharedDrumPreview = { id, transport, unsubscribe };
      void context.resume().then(() => transport.start(0, 0)).catch(reason => {
        if (this.sharedDrumPreview?.transport === transport) {
          this.stopDrumPreview();
          this.sharedError(reason);
        }
      });
      this.notify();
      return;
    }
    const context = this.clockNowOverride ? null : this.prepareAudioSync();
    if (!this.clockNowOverride && (!context || !this.masterBus)) throw new Error("Audio is unavailable.");
    const voice = new SY1TrackEngine({ id: "drum-preview", name: "Drum Preview", machineId: track.machineId,
      volume: track.volume, pan: track.pan });
    const copySound = () => {
      if (voice.machineId !== track.machineId) { this.stopDrumPreview(); return; }
      voice.loadPatchSnapshot(track.patch, track.presetId, track.presetName);
      voice.setVolume(track.volume);
      voice.setPan(track.pan);
    };
    copySound();
    voice.syncTempo(this.bpm);
    if (context && this.masterBus) void voice.attachAudio(context, this.masterBus.sum);
    const now = this.nowAudioTime();
    const preview = {
      track, voice, sequence: new LiveDrumSequence(), scheduled: [] as NonNullable<SY1StudioEngine['drumPreview']>['scheduled'],
      anchorTime: now + (context ? PLAY_START_LEAD_SEC : 0), anchorTick: 0, cursorTick: 0,
      unsubscribe: track.onChange(copySound)
    };
    this.drumPreview = preview;
    this.stepScheduler(now);
    this.startSchedulerTimer();
    this.notify();
  }

  stopDrumPreview(): void {
    if(this.nativeSession){if(this.nativeSession.stopPreview())this.notify();return;}
    if (this.sharedDrumPreview) {
      const preview = this.sharedDrumPreview;
      this.sharedDrumPreview = null;
      preview.unsubscribe();
      preview.transport.dispose();
      this.notify();
    }
    const preview = this.drumPreview;
    if (!preview) return;
    this.drumPreview = null;
    if (!this.playing && this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    for(let i=preview.scheduled.length-1;i>=0;i--)preview.scheduled[i].handle?.cancel();
    preview.scheduled=[];
    preview.unsubscribe();
    preview.voice.dispose();
    this.notify();
  }

  private getDrumPreviewTick(now: number): number {
    const preview = this.drumPreview!;
    return preview.anchorTick + Math.max(0, now - preview.anchorTime) * this.ticksPerSecond(this.bpm);
  }

  private dispatchPreviewHit(preview: NonNullable<SY1StudioEngine['drumPreview']>, hit: {tick:number;midi:number;velocity:number}, at:number): void {
    const handle=preview.voice.scheduleDrumNote(hit.midi,hit.velocity,at);
    const actualAt=handle?.at??at;
    preview.scheduled.push({tick:hit.tick,midi:hit.midi,velocity:hit.velocity,at:actualAt,handle});
    this.dispatchObserver?.({trackId:preview.track.id,source:"drum-preview",
      event:{type:"noteOn",tick:hit.tick,midi:hit.midi,velocity:hit.velocity},audioTime:actualAt});
  }

  private stepDrumPreview(now: number): void {
    const preview = this.drumPreview;
    if (!preview) return;
    preview.scheduled=preview.scheduled.filter(h=>h.at>now);
    const tick = this.getDrumPreviewTick(now);
    if ((tick - preview.cursorTick) * this.secondsPerTick(this.bpm) > SCHEDULER_STALL_THRESHOLD_SEC) {
      preview.sequence.reset();
    }
    const start = Math.max(tick, preview.cursorTick);
    const end = tick + LOOKAHEAD_SEC * this.ticksPerSecond(this.bpm);
    if (end <= start) return;
    const anchor = Math.max(now, preview.anchorTime);
    preview.sequence.drain(preview.track, start, end, this.bpm, hit => {
      const at = anchor + (hit.tick - tick) * this.secondsPerTick(this.bpm);
      this.dispatchPreviewHit(preview,hit,at);
    });
    preview.cursorTick = end;
  }

  insertDrumPattern(id: string, tick = this.getCurrentTick()): number {
    const track = this.getTrack(id);
    if (!track?.isDrumTrack()) throw new Error("Choose a drum track.");
    const bank = track.getTrackDrumBank();
    const pattern = drumPatternMidi(bank.patterns[bank.selected], track.patch, this.bpm);
    const start = this.regions.insertPattern(id, tick, pattern.length, pattern.events, true);
    this.liveDrums.delete(id);
    if (this.isDrumPreviewEnabled(id)) this.stopDrumPreview();
    this.notify();
    return start;
  }

  isLiveDrumEnabled(id: string): boolean {
    if(!this.nativeSession)return this.liveDrums.has(id);
    const t=this.getTrack(id);return this.liveDrums.has(id)&&!!t?.isDrumTrack()&&!t.events.length&&!t.getRegions(this.getTotalTicks()).length;
  }

  /** Enable an explicit live pattern source; never overwrite or mask an existing clip. */
  setLiveDrumEnabled(id: string, enabled: boolean): void {
    if (this.recording || this.preparingRecord) throw new Error("Stop recording before changing Live Pattern.");
    const track = this.getTrack(id);
    if (!track?.isDrumTrack()) throw new Error("Choose a drum track.");
    if (enabled) {
      if (track.events.length || track.getRegions(this.getTotalTicks()).length) throw new Error("Use an empty drum track for Live Pattern, or insert the pattern as MIDI.");
      if (!this.liveDrums.has(id)) this.liveDrums.set(id,new LiveDrumSequence());
    } else this.liveDrums.delete(id);
    this.notify();
  }

  /** Eligible finite drum arrangements retain the exact existing synthesis,
   * randomization, effects and native start times. No rendered samples/cache.
   * The bounded native queue survives short UI stalls, but is not an
   * unbounded audio-thread drum synthesizer. Dense scores fall back safely. */
  private canBufferFiniteDrum(track:SY1TrackEngine,period=0):boolean {
    if(!track.isDrumTrack()||!track.isAudioAttached()||!track.events.length||this.liveDrums.has(track.id))return false;
    track.ensureEventsSorted();
    const span=DRUM_AHEAD_SEC*this.ticksPerSecond();
    const hits:number[]=[];
    for(const ev of track.events){
      if(ev.type!=="noteOn"&&ev.type!=="noteOff")return false;
      if(ev.type!=="noteOn")continue;
      if(period&&ev.tick>=period)continue;
      hits.push(ev.tick);
    }
    return hits.length>0&&maxDrumWindowHits(hits,span,period)<=DRUM_MAX_WINDOW_HITS;
  }
  private refillFiniteDrums(now:number):void {
    if(!this.finiteDrumCursors.size)return;
    const tps=this.ticksPerSecond(this.anchorBpm);
    const secPerTick=1/tps;
    const total=this.getTotalTicks();
    for(const [id,state] of this.finiteDrumCursors){
      const track=this.getTrack(id);
      if(!track)continue;
      const limit=state.period?Infinity:total;
      const current=Math.min(limit,Math.max(0,(now-state.origin)*tps));
      const end=Math.min(limit,Math.max(0,(now+DRUM_AHEAD_SEC-state.origin)*tps));
      const visit=(from:number,to:number,emit:boolean)=>{
        let cursor=from;
        // A long blocked/suspended host must not scan arbitrarily many cycles.
        if(state.period&&to-from>state.period*4){
          const cycles=Math.floor((to-from)/state.period)-1;
          if(!emit){
            let count=0;
            track.forEachEventInRange(0,state.period,ev=>{if(ev.type==="noteOn")count++;});
            this.finiteDrumStats.missed+=cycles*count;
            cursor+=cycles*state.period;
          }
        }
        while(cursor<to){
          const cycle=state.period?Math.floor(cursor/state.period)*state.period:0;
          const stop=state.period?Math.min(to,cycle+state.period):to;
          if(stop<=cursor)break;
          track.forEachEventInRange(cursor-cycle,stop-cycle,ev=>{
            if(ev.type!=="noteOn")return;
            if(!emit){this.finiteDrumStats.missed++;return;}
            const at=state.origin+(cycle+ev.tick)*secPerTick;
            this.dispatchTransportDrum(track,ev,at);
            this.finiteDrumStats.queued++;
          });
          cursor=stop;
        }
      };
      if(state.tick<current){visit(state.tick,current,false);state.tick=current;}
      if(state.tick>=limit||(state.tick-current)/tps>=DRUM_REFILL_SEC||end<=state.tick)continue;
      visit(state.tick,end,true);state.tick=end;
    }
    this.finiteDrumStats.maxQueued=Math.max(this.finiteDrumStats.maxQueued,this.scheduledTransportDrums.length);
  }

  private dispatchTransportDrum(track:SY1TrackEngine,hit:{tick:number;midi:number;velocity:number},at:number,capture?:SY1StudioEngine['pendingDrumCapture'][number]):void {
    const handle=track.audible?track.scheduleDrumNote(hit.midi,hit.velocity,at):undefined;
    const actualAt=handle?.at??at;
    if(capture)capture.at=actualAt;
    this.scheduledTransportDrums.push({track,tick:hit.tick,midi:hit.midi,velocity:hit.velocity,at:actualAt,handle,capture});
    this.dispatchObserver?.({trackId:track.id,event:{type:"noteOn",tick:hit.tick,midi:hit.midi,velocity:hit.velocity},audioTime:actualAt});
  }
  private cancelTransportDrums():void {
    for(let i=this.scheduledTransportDrums.length-1;i>=0;i--)this.scheduledTransportDrums[i].handle?.cancel();
    this.scheduledTransportDrums=[];
  }
  private retimeTransportDrums(now:number,anchor:number,ratio:number):void {
    const redo:typeof this.scheduledTransportDrums=[];
    for(let i=this.scheduledTransportDrums.length-1;i>=0;i--){
      const h=this.scheduledTransportDrums[i];
      if(h.at>now && (h.handle?h.handle.cancel():true))redo.push(h);
    }
    this.scheduledTransportDrums=[];
    for(const h of redo.reverse())this.dispatchTransportDrum(h.track,h,anchor+(h.at-anchor)*ratio,h.capture);
  }

  private flushDrumCapture(now: number, stopping = false): void {
    if (!this.pendingDrumCapture.length) return;
    const remaining: typeof this.pendingDrumCapture = [];
    for (const h of this.pendingDrumCapture) {
      if (h.at > now + 1e-7) { if (!stopping) remaining.push(h); continue; }
      if (!this.canCapturePerformanceAt(h.at) || !h.track.armed || this.getTrack(h.track.id) !== h.track) continue;
      const key = `${h.track.id}:${h.tick}:${h.midi}`;
      if (this.recordedDrumHits.has(key)) continue;
      this.recordedDrumHits.add(key);
      const limit = this.loopEnabled && h.tick < this.getLoopEndTick() ? this.getLoopEndTick() : this.getTotalTicks();
      const duration = stopping ? Math.min(h.duration, Math.max(1,Math.round((now-h.at)*this.ticksPerSecond()))) : h.duration;
      const on:StudioMidiEvent={type:"noteOn",tick:h.tick,midi:h.midi,velocity:h.velocity};
      const off:StudioMidiEvent={type:"noteOff",tick:Math.min(limit,h.tick+duration),midi:h.midi};
      if(this.patternOverdub.has(h.track.id)){this.patternCapturedEvents.add(on);this.patternCapturedEvents.add(off);}
      this.addRecordedEvent(h.track,on,h.at);
      this.addRecordedEvent(h.track,off,h.at);
    }
    this.pendingDrumCapture = remaining;
  }

  private scheduleSegment(startTick: number, endTick: number, segStartAudio: number, secPerTick: number, onlyTracks?: ReadonlySet<string>): void {
    if (endTick <= startTick) return;
    const observer = this.dispatchObserver;
    const replacingArmed = this.recording && this.recordingMode === "replace";
    for (let ti = 0; ti < this.tracks.length; ti++) {
      const track = this.tracks[ti];
      if (onlyTracks && !onlyTracks.has(track.id)) continue;
      if(this.finiteScoreTracks.has(track.id)||this.finiteDrumCursors.has(track.id))continue;
      const sequence = this.liveDrums.get(track.id);
      const overdub = this.recording ? this.patternOverdub.get(track.id) : undefined;
      if (sequence && track.isDrumTrack()) {
        // Live is an explicit source on an empty track. If a clip was added
        // during preview, restore normal arrangement playback instead of doubling.
        if (!this.recording && (track.events.length || track.getRegions(this.getTotalTicks()).length)) this.liveDrums.delete(track.id);
        else {
          sequence.drain(track, startTick, endTick, this.bpm, hit => {
            if(overdub?.has(hit.tick+":"+hit.midi))return;
            const at = segStartAudio + (hit.tick - startTick) * secPerTick;
            const capture={track,...hit,at};
            this.dispatchTransportDrum(track,hit,at,capture);
            this.pendingDrumCapture.push(capture);
          });
          if(!overdub || replacingArmed)continue;
        }
      }
      if (track.events.length === 0) continue;
      // In explicit Replace recording mode, suppress playback of the armed track's old clip while hearing all other tracks.
      if (replacingArmed && track.armed) continue;

      let openSet: Set<number> | undefined;
      const skipMutedNoteOn = !track.audible && !observer;
      track.forEachEventInRange(startTick, endTick, (ev) => {
        if(overdub && this.patternCapturedEvents.has(ev))return;
        if (skipMutedNoteOn && ev.type === "noteOn") return;
        const at = segStartAudio + (ev.tick - startTick) * secPerTick;
        const capturedAt = this.performanceCaptureTimes.get(ev);
        // A loop is at least one full bar. 250 ms covers lookahead/rounding, without
        // suppressing the same MIDI event when the song visits it on the next pass.
        if (capturedAt !== undefined && at <= capturedAt + 0.25) return;
        if (!openSet) {
          openSet = this.playbackOpenNotes.get(track.id);
          if (!openSet) {
            openSet = new Set<number>();
            this.playbackOpenNotes.set(track.id, openSet);
          }
        }
        if (skipMutedNoteOn && ev.type === "noteOff" && !openSet.has(ev.midi)) return;
        if(track.isDrumTrack() && ev.type==="noteOn"){
          this.dispatchTransportDrum(track,ev,at);
          return;
        }
        this.dispatchEventToTrack(track, ev, at, openSet);
        if (observer) {
          observer({ trackId: track.id, event: ev, audioTime: at });
        }
      });
    }
  }

  private dispatchEventToTrack(
    track: SY1TrackEngine,
    ev: StudioMidiEvent,
    at: number,
    openSet: Set<number>
  ): void {
    if (ev.type === "noteOn") {
      track.noteOn(ev.midi, ev.velocity, at);
      openSet.add(ev.midi);
    } else if (ev.type === "noteOff") {
      track.noteOff(ev.midi, at);
      openSet.delete(ev.midi);
    } else if (ev.type === "cc") {
      if (ev.cc === 64) {
        const down = ev.value >= 64;
        track.setSustainPedal(down, at);
        if (down) this.playbackSustainDown.add(track.id);
        else this.playbackSustainDown.delete(track.id);
      } else if (ev.cc === 1) {
        track.setModWheel(ev.value / 127);
      }
    } else if (ev.type === "pitchBend") {
      track.setPitchBend(ev.value);
    }
  }

  private releasePlaybackNotes(at: number, onlyTracks?: ReadonlySet<string>): void {
    for (const track of this.tracks) {
      if (onlyTracks && !onlyTracks.has(track.id)) continue;
      if (this.playbackSustainDown.has(track.id)) {
        track.setSustainPedal(false, at);
        this.playbackSustainDown.delete(track.id);
      }
      const open = this.playbackOpenNotes.get(track.id);
      if (open && open.size > 0) {
        open.forEach((midi) => {
          track.noteOff(midi, at);
        });
        open.clear();
      }
    }
  }

  private addRecordedEvent(track: SY1TrackEngine, event: StudioMidiEvent, captureAt?: number): void {
    if (captureAt !== undefined) this.performanceCaptureTimes.set(event, captureAt);
    // Captured MIDI changes the take, not the current render graph or mixer.
    // Keep UI/recovery notifications, but avoid a transport sync per receipt.
    if (!this.sharedTransport || !this.recording) { track.addEvent(event); return; }
    this.capturingSharedEvent = true;
    try { track.addEvent(event); }
    finally { this.capturingSharedEvent = false; }
  }

  private recordNoteOn(track: SY1TrackEngine, midi: number, velocity: number, tick: number, captureAt?: number): void {
    let notes = this.liveRecordedOpenNotes.get(track.id);
    if (!notes) {
      notes = new Map();
      this.liveRecordedOpenNotes.set(track.id, notes);
    }
    if (notes.has(midi)) this.recordNoteOff(track, midi, tick, captureAt);
    this.addRecordedEvent(track, { type: "noteOn", tick, midi, velocity }, captureAt);
    notes.set(midi, { tick, velocity });
  }

  private recordNoteOff(track: SY1TrackEngine, midi: number, tick: number, captureAt?: number): void {
    const notes = this.liveRecordedOpenNotes.get(track.id);
    const note = notes?.get(midi);
    if (!notes || !note) return;
    // Generated MIDI can report a scheduled release across the loop seam in advance.
    const end = this.loopEnabled && tick < note.tick ? this.getLoopEndTick() : tick;
    this.addRecordedEvent(track, { type: "noteOff", tick: Math.max(note.tick + 1, end), midi }, captureAt);
    notes.delete(midi);
  }

  private finishRecordingLoopBoundary(now: number): void {
    const wrap = this.pendingLoopWrap;
    if (!wrap || now < wrap.at) return;
    this.pendingLoopWrap = null;
    if (this.recording) this.closeLiveRecordedNotes(wrap.end, wrap.start);
  }

  private closeLiveRecordedNotes(closeTick: number, reopenAt?: number,skipGeneratedReopen=false): void {
    for (const [trackId, notes] of this.liveRecordedOpenNotes) {
      const track = this.getTrack(trackId);
      if (!track) continue;
      for (const [midi, note] of notes) {
        track.addEvent({ type: "noteOff", tick: Math.max(note.tick + 1, Math.round(closeTick)), midi });
        if(skipGeneratedReopen&&this.sharedArpOpen.get(trackId)?.delete(midi)){
          // The renderer starts the next generated gate itself; don't invent
          // a held note at the seam as for a physical key.
          notes.delete(midi);
        }else if (reopenAt !== undefined) {
          track.addEvent({ type: "noteOn", tick: reopenAt, midi, velocity: note.velocity });
          notes.set(midi, { ...note, tick: reopenAt });
        }
      }
      if (reopenAt === undefined) notes.clear();
    }
  }

  // ------------------------------------------------------------- live input ----
  private resolveLiveTargets(midiChannel: number): SY1TrackEngine[] {
    if (this.recording) {
      const armed = this.tracks.filter((t) => {
        if (!t.armed) return false;
        if (midiChannel === 0 || t.midiChannel === 0) return true;
        return t.midiChannel === midiChannel;
      });
      if (armed.length > 0) return armed;
      if (midiChannel > 0) return [];
      return [this.getFocusedTrack()];
    }

    if (midiChannel > 0) {
      const matched = this.tracks.filter((t) => t.midiChannel === midiChannel);
      if (matched.length > 0) return matched;
    }
    return [this.getFocusedTrack()];
  }

  private stopLiveArpTimer(): void {
    if (this.liveArpTimer !== null) clearInterval(this.liveArpTimer);
    this.liveArpTimer = null;
  }

  private liveArpStart(track: SY1TrackEngine, now: number): number {
    if (!this.playing) return now + 0.005;
    if (now < this.anchorAudioTime) return this.anchorAudioTime;
    const tick = this.getCurrentTick(now);
    const division = arpStepBeats(track.patch) * STUDIO_PPQ;
    // Align to the transport subdivision without scheduling into the past.
    const nextTick = Math.ceil((tick + 0.005 * this.ticksPerSecond()) / division) * division;
    return now + (nextTick - tick) * this.secondsPerTick();
  }

  /** Independent live ARP clock also works while transport is stopped.
   * Recorded regions contain the generated sounding notes; region playback is unchanged. */
  stepLiveArpeggiators(now = this.nowAudioTime()): void {
    if (!Number.isFinite(now)) return;
    let running = false;
    for (const track of this.tracks) {
      for (const pulse of track.liveArpeggiator.drain(track.patch, this.bpm, now)) {
        track.playArpPulse(pulse);
        if (track.armed && this.canCapturePerformanceAt(pulse.at)) {
          this.capturePerformanceMidi(track.id, [0x90, pulse.midi, Math.max(1, Math.round(pulse.velocity * 127))], pulse.at);
          this.capturePerformanceMidi(track.id, [0x80, pulse.midi, 0], pulse.off);
        }
      }
      running ||= track.liveArpeggiator.running;
    }
    if (!running) this.stopLiveArpTimer();
  }

  liveNoteOn(midi: number, velocity = 0.85, midiChannel = 0): void {
    if(this.nativeSession){try{this.nativeSession.noteOn(midi,velocity);}catch(e){this.nativeSession.error(e);}this.notifyKeys();return;}
    if (!this.sharedTransport && !this.clockNowOverride) this.prepareAudioSync();
    const m = Math.max(0, Math.min(127, Math.round(midi)));
    const vel = Math.max(1 / 127, Math.min(1, Number(velocity) || 0.85));
    const targets = this.resolveLiveTargets(midiChannel);
    if (targets.length === 0) return;
    // Direct performance on a score track requires the original pitch/hold
    // ownership semantics. Fall back before dispatching the live note.
    const liveScoreIds=targets.filter(t=>this.finiteScoreTracks.has(t.id)).map(t=>t.id);
    if(liveScoreIds.length)this.refreshRegionPlayback(liveScoreIds);

    let heldSet = this.liveHeldTracksByMidi.get(m);
    if (!heldSet) {
      heldSet = new Set<string>();
      this.liveHeldTracksByMidi.set(m, heldSet);
    }

    const now = this.nowAudioTime();
    this.finishRecordingLoopBoundary(now);
    const tick = this.recording ? Math.round(this.getCurrentTick(now)) : 0;

    for (const track of targets) {
      heldSet.add(track.id);
      if (this.sharedTransport || this.sharedDrumPreview) { this.sharedMidi(track, 0x90, m, Math.round(vel * 127)); continue; }
      if (!track.isDrumTrack() && track.patch.arpOn === "on") {
        track.liveArpeggiator.noteOn(m, vel, track.patch, this.liveArpStart(track, now));
        if (!this.clockNowOverride && this.liveArpTimer === null) {
          this.liveArpTimer = setInterval(() => this.stepLiveArpeggiators(), SCHEDULER_INTERVAL_MS);
        }
        continue;
      }
      track.noteOn(m, vel, 0);

      if (this.canCapturePerformanceAt(now) && track.armed) {
        this.recordNoteOn(track, m, vel, tick);
      }
    }
    this.notifyKeys();
  }

  liveNoteOff(midi: number, midiChannel = 0): void {
    if(this.nativeSession){try{this.nativeSession.noteOff(midi);}catch(e){this.nativeSession.error(e);}this.notifyKeys();return;}
    const m = Math.max(0, Math.min(127, Math.round(midi)));
    const heldSet = this.liveHeldTracksByMidi.get(m);
    const targets =
      heldSet && heldSet.size > 0
        ? this.tracks.filter((t) => heldSet.has(t.id) && (midiChannel === 0 || t.midiChannel === 0 || t.midiChannel === midiChannel))
        : this.resolveLiveTargets(midiChannel);

    const now = this.nowAudioTime();
    this.finishRecordingLoopBoundary(now);
    const tick = this.recording ? Math.round(this.getCurrentTick(now)) : 0;

    for (const track of targets) {
      heldSet?.delete(track.id);
      if (this.sharedTransport || this.sharedDrumPreview) { this.sharedMidi(track, 0x80, m, 0); continue; }
      if (track.liveArpeggiator.noteOff(m, track.patch)) continue;
      track.noteOff(m, 0);

      if (this.canCapturePerformanceAt(now) && track.armed) {
        this.recordNoteOff(track, m, tick);
      }
    }
    if (heldSet && heldSet.size === 0) this.liveHeldTracksByMidi.delete(m);
    this.notifyKeys();
  }

  livePitchBend(norm: number, midiChannel = 0): void {
    if(this.nativeSession){try{this.nativeSession.bend(norm);}catch(e){this.nativeSession.error(e);}return;}
    const v = Math.max(-1, Math.min(1, Number(norm) || 0));
    const targets = this.resolveLiveTargets(midiChannel);
    const now = this.nowAudioTime();
    this.finishRecordingLoopBoundary(now);
    const tick = this.recording ? Math.round(this.getCurrentTick(now)) : 0;
    for (const track of targets) {
      if (this.sharedTransport || this.sharedDrumPreview) {
        const raw = Math.min(16383, Math.round(8192 + v * 8192));
        this.sharedMidi(track, 0xe0, raw & 127, raw >> 7);
        continue;
      }
      track.setPitchBend(v);
      if (this.canCapturePerformanceAt(now) && track.armed) {
        track.addEvent({ type: "pitchBend", tick, value: v });
      }
    }
  }

  liveCC(cc: number, value: number, midiChannel = 0): void {
    if(this.nativeSession){try{this.nativeSession.cc(cc,value);}catch(e){this.nativeSession.error(e);}return;}
    let targets = this.resolveLiveTargets(midiChannel);
    const now = this.nowAudioTime();
    this.finishRecordingLoopBoundary(now);
    const tick = this.recording ? Math.round(this.getCurrentTick(now)) : 0;
    const val7 = Math.max(0, Math.min(127, Math.round(value)));
    if(cc===64){
      if(val7>=64){for(const t of targets)this.liveSustainOwners.add(t.id);}
      else {
        // CC64 up must reach the original pedal-down destinations even when
        // focus or record arming has changed in the meantime.
        const ids=new Set([...targets.map(t=>t.id),...this.liveSustainOwners]);
        targets=this.tracks.filter(t=>ids.has(t.id));
        this.liveSustainOwners.clear();
      }
    }
    for (const track of targets) {
      if (this.sharedTransport || this.sharedDrumPreview) {
        if (cc === 1 || cc === 64) this.sharedMidi(track, 0xb0, cc, val7);
        continue;
      }
      if (cc === 64) {
        track.setSustainPedal(val7 >= 64, 0);
        if (this.canCapturePerformanceAt(now) && track.armed) {
          track.addEvent({ type: "cc", tick, cc: 64, value: val7 });
        }
      } else if (cc === 1) {
        track.setModWheel(val7 / 127);
        if (this.canCapturePerformanceAt(now) && track.armed) {
          track.addEvent({ type: "cc", tick, cc: 1, value: val7 });
        }
      }
    }
  }

  liveModWheel(norm: number, midiChannel = 0): void {
    const val7 = Math.max(0, Math.min(127, Math.round(Math.max(0, Math.min(1, norm)) * 127)));
    this.liveCC(1, val7, midiChannel);
  }

  isFocusedNoteSounding(midi: number): boolean {
    if(this.nativeSession)return this.nativeSession.held(midi);
    if (this.sharedTransport || this.sharedDrumPreview) return this.liveHeldTracksByMidi.get(midi)?.has(this.getFocusedTrack().id) ?? false;
    return this.getFocusedTrack().isNoteSounding(midi);
  }

  // ------------------------------------------------------- live WAV recorder ---
  /** MIDI capture must not depend on the optional real-time WAV recorder.
   * Keep graph/capacity errors fatal; only this auxiliary recorder may fail. */
  private async prepareOptionalMixCapture(ctx = getAudioCtxIfAny(), source: AudioNode | undefined = this.masterBus?.tap): Promise<void> {
    try {
      if (await this.startLiveMixRecorder(ctx, source)) return;
    } catch (reason) {
      this.liveRecWarning = "Live WAV unavailable; MIDI recording continues: " + (reason instanceof Error ? reason.message : String(reason));
      return;
    }
    this.liveRecWarning = "Live WAV unavailable; MIDI recording continues";
  }

  private async startLiveMixRecorder(ctx = getAudioCtxIfAny(), source: AudioNode | undefined = this.masterBus?.tap): Promise<boolean> {
    if (this.recorder || !ctx || !source || source.context !== ctx) return false;
    const ok = await ensureRecorderWorklet(ctx);
    if (!ok) return false;

    const node = new AudioWorkletNode(ctx, "sy1-recorder", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
      processorOptions: { pooled: this.sharedTransportActive() }
    });
    const sink = ctx.createGain();
    sink.gain.value = 0;

    const rec: LiveRecorderSession = {
      ctx,
      node,
      sink,
      source,
      chunks: [[], []],
      frames: 0,
      bpm: this.bpm,
      firstFrame:null,
      startAt:null
    };

    this.liveRecWarning = "";
    node.port.onmessage = (e) => {
      const d = e.data;
      if(d && Number.isFinite(d.start))rec.firstFrame=Math.round(d.start*ctx.sampleRate);
      if (d?.error && this.recorder === rec) {
        this.liveRecWarning = String(d.error);
        window.dispatchEvent(new CustomEvent("sy1-studio-take-error", { detail: this.liveRecWarning }));
        void this.stop(true);
        return;
      }
      if (d && d.l) {
        const count = d.count ?? d.l.length;
        rec.chunks[0].push(d.l.subarray(0, count));
        rec.chunks[1].push(d.r.subarray(0, count));
        rec.frames += count;
        // Replacement buffers are allocated on the main thread, never in the
        // rendering callback. The transferred capture stays owned by the take.
        if (d.pooled && this.recorder === rec) {
          const left = new Float32Array(d.l.length), right = new Float32Array(d.r.length);
          rec.node.port.postMessage({ type: "buffer", left, right }, [left.buffer, right.buffer]);
        }

        const sec = rec.frames / ctx.sampleRate;
        const estBytes = rec.frames * STUDIO_LIVE_BYTES_PER_FRAME;
        const hitTimeCap = sec >= RECORDER_MAX_SECONDS;
        const hitRamCap = estBytes >= this.maxLiveRamBytes;

        if (!hitTimeCap && !hitRamCap && (sec >= RECORDER_MAX_SECONDS * 0.85 || estBytes >= this.maxLiveRamBytes * 0.85)) {
          if (!this.liveRecWarning) {
            this.liveRecWarning = "Approaching recording memory/time limit";
            this.notify();
          }
        }

        // Strictly preserve the 30-minute safety cap AND prevent browser OOM
        if (this.recorder === rec && (hitTimeCap || hitRamCap)) {
          this.liveRecWarning = hitTimeCap
            ? "Stopped at 30-minute live recording safety limit"
            : "Stopped safely at browser memory limit";
          void this.stop();
        }
      }
    };

    try {
      source.connect(node);
      node.connect(sink);
      sink.connect(ctx.destination);
      this.recorder = rec;
    } catch (error) {
      node.port.onmessage = null;
      try { source.disconnect(node); } catch {}
      try { node.disconnect(); sink.disconnect(); } catch {}
      throw error;
    }
    return true;
  }

  private stopLiveMixRecorder(endAt = this.nowAudioTime()): Promise<void> {
    const rec = this.recorder;
    if (!rec) return Promise.resolve();
    this.recorder = null;

    return new Promise((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        try { rec.node.port.onmessage = null; } catch (e) {}
        try { rec.source.disconnect(rec.node); } catch (e) {}
        try { rec.node.disconnect(); rec.sink.disconnect(); } catch (e) {}
        const rate=rec.ctx.sampleRate;
        const trimmed=rec.firstFrame!==null&&rec.startAt!==null&&endAt>rec.startAt
          ? trimCaptureWindow(rec.chunks,rec.firstFrame,Math.round(rec.startAt*rate),Math.round(endAt*rate))
          : {chunks:[[],[]],frames:0,missingFrames:0};
        if(trimmed.missingFrames>0)this.liveRecWarning=(this.liveRecWarning?this.liveRecWarning+'; ':'')+'Recording audio was incomplete; missing '+trimmed.missingFrames+' frames';
        if (trimmed.frames > 0) {
          const wav = encodeWav(trimmed.chunks, trimmed.frames, rate);
          this.lastLiveTake = {
            wav,
            sampleRate: rec.ctx.sampleRate,
            durationSec: trimmed.frames / rate,
            frames: trimmed.frames,
            bpm: rec.bpm,
            kind: "live",
            createdAt: Date.now()
          };
        }
        // Release raw Float32 capture chunks immediately so multi-megabyte buffers can be GC'd
        rec.chunks[0].length = 0;
        rec.chunks[1].length = 0;
        resolve();
      };
      const prev = rec.node.port.onmessage;
      const timer = setTimeout(finish, 400);
      rec.node.port.onmessage = (e) => {
        if (prev) (prev as any).call(rec.node.port, e);
        if (e.data && e.data.done) {
          clearTimeout(timer);
          finish();
        }
      };
      rec.node.port.postMessage("stop");
    });
  }

  getLastLiveTake(): StudioTake | null {
    return this.lastLiveTake;
  }

  // ---------------------------------------------- project save / load ---------
  getProjectId(): string {
    return this.projectId;
  }

  getProjectName(): string {
    return this.projectName;
  }

  setProjectName(name: string): void {
    const clean = sanitizeProjectName(name);
    if (clean === this.projectName) return;
    this.projectName = clean;
    this.notify();
  }

  setMaxLiveRamBytesForTesting(bytes: number): void {
    this.maxLiveRamBytes = Math.max(1024, Math.round(bytes));
  }

  /** Capture a complete, serializable snapshot of the Studio project. */
  exportProject(): StudioProjectData {
    return {
      format: STUDIO_PROJECT_FORMAT,
      version: STUDIO_PROJECT_VERSION,
      id: this.projectId,
      name: this.projectName,
      savedAt: Date.now(),
      ...(this.masterTrimDb!==0?{masterTrimDb:this.masterTrimDb}:{}),
      bpm: this.bpm,
      bars: this.bars,
      loopEnabled: this.loopEnabled,
      loopStartBar: this.loopStartBar,
      loopEndBar: this.loopEndBar,
      focusedTrackId: this.focusedTrackId,
      recordingSettings: this.getRecordingSettings(),
      tracks: this.tracks.map((t) => {
        t.ensureEventsSorted();
        const regions = t.getRegions(this.getTotalTicks());
        return {
          id: t.id,
          name: t.name,
          machineId: t.machineId,
          presetId: t.presetId,
          presetName: t.presetName,
          patch: { ...t.patch },
          volume: t.volume,
          pan: t.pan,
          mute: t.mute,
          solo: t.solo,
          armed: t.armed,
          midiChannel: t.midiChannel,
          ...(t.freezeMode ? { freezeMode: t.freezeMode } : {}),
          events: regions.length ? flattenRegions(regions) : [],
          regions: regions.map(cloneRegion)
        };
      })
    };
  }

  /** Serialize the real edited V12 arrangement for the prepared C++ bridge.
   * This is a control-side snapshot, not a second audio engine. The existing
   * WebView remains web-only until the native transport/recording contract is
   * complete; never send a partial project or silently fall back to web audio.
   * The current native endpoint consumes host PPQ, not the Studio loop clock.
   */
  exportNativePlayback() {
    const project = this.exportProject();
    return preparedPlayback(project, data => {
      const track = this.getTrack(data.id);
      if (!track) throw Error("Native Studio track disappeared");
      const prepared=preparedTrack(data, track, project.bpm);
      const macros: PreparedMacroBinding[] = data.id===project.focusedTrackId?STUDIO_MACRO_KEYS.flatMap<PreparedMacroBinding>(key=>{
        const slot=getParamMacro(key),definition=SYNTH_PARAMS[key];
        if(slot===undefined||!definition||!studioMacroSupported(key,engineKindForMachine(getStudioMachineDef(data.machineId))))return [];
        if(definition.type){
          const choices=PARAM_CHOICES[definition.type];
          if(!choices||choices.length<2||!choices.includes(String(data.patch[key])))return [];
          return [{slot,key,lo:0,hi:1,step:0,log:false,seed:paramNorm(key,data.patch[key]),choices:[...choices]}];
        }
        if(!Number.isFinite(data.patch[key]))return [];
        const {min:lo,max:hi,step=0,curve}=definition;
        const log=curve==="log";
        if(typeof lo!=="number"||typeof hi!=="number"||!Number.isFinite(lo)||!Number.isFinite(hi)||
          hi<=lo||!Number.isFinite(step)||step<0||(log&&lo<=0))throw Error(`Invalid native macro range: ${key}`);
        const seed=Math.max(0,Math.min(1,paramNorm(key,data.patch[key])));
        if(!Number.isFinite(seed))throw Error(`Invalid native macro seed: ${key}`);
        return [{slot,key,seed,lo,hi,step,log,choices:[]}];
      }):[];
      return {...prepared,nativePatch:{...prepared.nativePatch,macros},livePattern:this.isLiveDrumEnabled(data.id)};
    }, STUDIO_MAX_TRACKS);
  }

  compileDrumPunchIn(id:string,existing:readonly StudioMidiEvent[],first:number,replace:boolean) {
    const track=this.getTrack(id);
    if(!track?.isDrumTrack())throw Error("Choose a drum track.");
    const bank=track.getTrackDrumBank();
    const step=STUDIO_PPQ/4;
    const origin=Math.ceil(first/step)*step;
    const end=this.loopEnabled?this.getLoopEndTick():this.getTotalTicks();
    // Do not change already rendered notes. For Replace the original region
    // is preserved for undo and only the future backing score is suppressed.
    const base=replace?existing.filter(event=>event.tick<origin):existing;
    return compileSharedDrumScore(bank.patterns[bank.selected],track.patch,this.bpm,base,origin,origin,end);
  }

  exportSharedPlayback() {
    const editable = this.exportProject();
    const project = preparedPlayback(editable, data => {
      const track = this.getTrack(data.id);
      if (!track) throw Error("Shared Studio track disappeared");
      return preparedTrack(data, track, editable.bpm);
    }, STUDIO_MAX_TRACKS);
    const limit = this.getTotalTicks();
    return { ...project, tracks: project.tracks.map(prepared => {
      if (!this.isLiveDrumEnabled(prepared.trackId)) return prepared;
      const track = this.getTrack(prepared.trackId)!;
      const bank = track.getTrackDrumBank();
      const capturing=this.recording&&track.armed&&this.sharedDrumRecordOrigin!==null;
      const origin=capturing?this.sharedDrumRecordOrigin!:0;
      const first=capturing?(editable.loopEnabled?(editable.loopStartBar-1)*STUDIO_TICKS_PER_BAR:origin):0;
      const end=capturing&&editable.loopEnabled?editable.loopEndBar*STUDIO_TICKS_PER_BAR:limit;
      const existing=capturing&&this.recordingMode==="replace"?[]:prepared.events;
      const score=compileSharedDrumScore(bank.patterns[bank.selected],track.patch,editable.bpm,existing,origin,first,end);
      return { ...prepared, events:score.events, sharedDrumHits:score.hits };
    }) };
  }

  /** Isolated prepared drum preview. The editable arrangement is never changed.
   * A 12-step pattern repeats four times across three 4/4 bars (exact seam).
   * Probability is baked for this preview snapshot, as for inserted MIDI. */
  exportNativeDrumPreview(id:string) {
    const project=this.exportProject(), track=this.getTrack(id), data=project.tracks.find(t=>t.id===id);
    if(!track?.isDrumTrack()||!data)throw Error("Choose a drum track");
    const bank=track.getTrackDrumBank(), pattern=drumPatternMidi(bank.patterns[bank.selected],track.patch,project.bpm);
    const bars=pattern.length===3*STUDIO_PPQ?3:1;
    const events=Array.from({length:bars*4*STUDIO_PPQ/pattern.length},(_,i)=>pattern.events.map(e=>({...e,tick:e.tick+i*pattern.length}))).flat();
    const preview={...project,bars,loopEnabled:true,loopStartBar:1,loopEndBar:bars,focusedTrackId:id,
      tracks:[{...data,events,regions:[],armed:false,midiChannel:0,freezeMode:undefined,mute:false,solo:false}]};
    const payload=preparedPlayback(preview,t=>preparedTrack(t,track,preview.bpm),STUDIO_MAX_TRACKS);
    return {...payload,transport:{format:"sy1-native-studio-transport",version:1,projectId:preview.id,beat:0,bpm:preview.bpm,playing:true,loopEnabled:true,loopStartBar:1,loopEndBar:bars}};
  }

  /** Mixer-only edits use the native mailbox; no voice/graph replacement. */
  exportNativeMixer() {
    return {format:"sy1-native-studio-mixer",version:1,projectId:this.projectId,masterTrimDb:this.getMasterTrimDb(),
      tracks:this.getTracks().map(({id,volume,pan,mute,solo})=>({trackId:id,volume,pan,mute,solo}))};
  }

  exportProjectJson(): string {
    return serializeStudioProject(this.exportProject());
  }

  exportProjectBlob(): Blob {
    return createProjectBlob(this.exportProject());
  }

  /**
   * Create a fresh, independent project with a brand-new unique stable project ID.
   * Never overwrites any previously saved project in storage. Blocked during recording.
   */
  async createNewProject(opts: {
    name?: string;
    bpm?: number;
    bars?: number;
    machineId?: string;
    presetId?: string;
  } = {}): Promise<StudioProjectData> {
    if (this.recording || this.preparingRecord) {
      throw new Error("Stop recording before creating a new project.");
    }
    await this.stop();
    this.clearSharedStandby();
    this.liveDrums.clear();
    for (const old of this.tracks) {
      old.dispose();
    }
    this.playbackOpenNotes.clear();
    this.playbackSustainDown.clear();
    this.liveHeldTracksByMidi.clear();
    this.liveSustainOwners.clear();
    this.liveRecordedOpenNotes.clear();
    this.lastLiveTake = null;this.nativeLiveTake=null;
    this.liveRecWarning = "";

    let nextId = createProjectId();
    while (nextId === this.projectId) nextId = createProjectId();
    this.projectId = nextId;
    this.projectName = sanitizeProjectName(opts.name ?? "Untitled Project");
    this.applyMasterTrim(import.meta.env?.MODE==="candidate" ? -6 : 0);
    const nextBpm = Math.max(40, Math.min(240, Math.round(opts.bpm ?? 110)));
    const nextBars = Math.max(STUDIO_MIN_BARS, Math.min(STUDIO_MAX_BARS, Math.round(opts.bars ?? 8)));
    this.bpm = nextBpm;
    this.anchorBpm = nextBpm;
    this.bars = nextBars;
    this.loopEnabled = true;
    this.loopStartBar = 1;
    this.loopEndBar = nextBars;
    this.playheadTick = 0;
    this.anchorTick = 0;
    this.cursorTick = 0;

    if (!this.isolatedTempo) {
      if (this.active) {
        this.hasRestoredBpmPending = false;
        setTempo(nextBpm);
      } else {
        this.hasRestoredBpmPending = true;
      }
    }

    const t1 = this.createTrackInstance(1, opts.presetId || DEFAULT_TRACK_PRESETS[0], true);
    if (opts.machineId && opts.machineId !== "sy1") {
      t1.applyMachinePreset(opts.machineId, opts.presetId || "");
    }
    const t2 = this.createTrackInstance(2, DEFAULT_TRACK_PRESETS[1], false);
    this.tracks = [t1, t2];
    this.focusedTrackId = t1.id;
    this.regions.reset();
    this.structuralHistory = [];
    this.structuralFuture = [];
    this.resetTrackSequence();
    this.recomputeAudibility();

    const ctx = getAudioCtxIfAny();
    if (ctx && this.masterBus && this.masterBus.ctx === ctx) {
      await Promise.all(this.tracks.map((t) => t.attachAudio(ctx, this.masterBus!.sum)));
    }

    this.notify();
    this.notifyKeys();
    return this.exportProject();
  }

  /**
   * Duplicate / Save As the current project under a brand-new unique project ID
   * while preserving all tracks, instruments, patches, MIDI regions, and settings.
   * Never alters or overwrites the original project ID in storage.
   */
  duplicateCurrentProject(newName?: string): StudioProjectData {
    if (this.recording || this.preparingRecord) {
      throw new Error("Stop recording before duplicating the project.");
    }
    let nextId = createProjectId();
    while (nextId === this.projectId) nextId = createProjectId();
    this.projectId = nextId;
    this.projectName = sanitizeProjectName(newName || `${this.projectName} Copy`);
    this.notify();
    return this.exportProject();
  }

  /**
   * Atomically validate and restore a Studio project.
   * Throws an Error without altering live engine state if recording is active or validation fails.
   */
  async loadProject(raw: unknown): Promise<StudioProjectData> {
    if (this.recording || this.preparingRecord) {
      throw new Error("Stop recording before switching projects.");
    }
    const check = validateStudioProject(raw);
    if (check.ok === false) {
      throw new Error(check.error);
    }
    const proj = check.project;

    await this.stop();
    this.clearSharedStandby();
    this.liveDrums.clear();
    for (const old of this.tracks) {
      old.dispose();
    }
    this.playbackOpenNotes.clear();
    this.playbackSustainDown.clear();
    this.liveHeldTracksByMidi.clear();
    this.liveSustainOwners.clear();
    this.liveRecordedOpenNotes.clear();
    this.lastLiveTake = null;this.nativeLiveTake=null;
    this.liveRecWarning = "";

    this.projectId = proj.id;
    this.projectName = proj.name;
    this.applyMasterTrim(normalizeMasterTrimDb(proj.masterTrimDb));
    this.bars = proj.bars;
    this.loopEnabled = proj.loopEnabled;
    this.loopStartBar = proj.loopStartBar;
    this.loopEndBar = proj.loopEndBar;
    this.playheadTick = 0;
    this.anchorTick = 0;
    this.cursorTick = 0;

    // Preserve standalone SY-1 tempo until Studio is actually opened
    this.bpm = proj.bpm;
    this.anchorBpm = proj.bpm;
    if (!this.isolatedTempo) {
      if (this.active) {
        this.hasRestoredBpmPending = false;
        setTempo(proj.bpm);
      } else {
        this.hasRestoredBpmPending = true;
      }
    }

    const rebuilt: SY1TrackEngine[] = [];
    for (const td of proj.tracks) {
      const track = new SY1TrackEngine({
        id: td.id,
        name: td.name,
        machineId: td.machineId || "sy1",
        presetId: td.presetId,
        volume: td.volume,
        pan: td.pan,
        midiChannel: td.midiChannel
      });
      track.loadPatchSnapshot({ ...td.patch }, td.presetId, td.presetName, td.machineId || "sy1");
      track.mute = td.mute;
      track.solo = td.solo;
      track.armed = td.armed;
      track.freezeMode = td.freezeMode;
      if (td.regions) track.setRegions(td.regions, td.events);
      else track.setEvents(td.events);
      track.syncTempo(proj.bpm);
      track.onChange(() => this.notify());
      rebuilt.push(track);
    }

    this.tracks = rebuilt;
    this.regions.reset();
    this.structuralHistory = [];
    this.structuralFuture = [];
    this.resetTrackSequence();
    this.setRecordingSettings(
      proj.recordingSettings || { metronome: false, countIn: false, clickVolume: 0.25, mode: "overdub" }
    );
    this.focusedTrackId = rebuilt.some((t) => t.id === proj.focusedTrackId)
      ? proj.focusedTrackId
      : rebuilt[0].id;
    this.recomputeAudibility();

    // If audio is already live on a shared AudioContext, re-attach restored tracks immediately
    const ctx = getAudioCtxIfAny();
    if (ctx && this.masterBus && this.masterBus.ctx === ctx) {
      await Promise.all(this.tracks.map((t) => t.attachAudio(ctx, this.masterBus!.sum)));
    }

    this.notify();
    this.notifyKeys();
    return proj;
  }

  // --------------------------------------------------- MIDI & WAV exports -----
  exportMidiBytes(projectName?: string): Uint8Array {
    const title = projectName || this.projectName || "SY-1 Studio";
    return encodeStudioMidi(
      this.tracks.map((t) => {
        const m = getStudioMachineDef(t.machineId);
        // GM drum channel 10 (1-indexed) when a drum track is on "All" (0)
        const ch = t.isDrumTrack() && t.midiChannel === 0 ? 10 : t.midiChannel;
        return {
          name: `${t.name} [${m.name}: ${t.presetName}]`,
          midiChannel: ch,
          events: t.events
        };
      }),
      this.bpm,
      this.getTotalTicks(),
      title
    );
  }

  exportMidiBlob(projectName?: string): Blob {
    const bytes = this.exportMidiBytes(projectName);
    return new Blob([bytes.buffer as ArrayBuffer], { type: "audio/midi" });
  }

  /**
   * Shared deterministic OfflineAudioContext renderer used by both Full Mix bounce
   * and per-track 24-bit Stereo PCM Stem bounce so every stem is guaranteed to be
   * sample-aligned with the mix (identical pre-roll, frame count, and event timing).
   */
  private async renderTracksOffline(
    selectedTracks: SY1TrackEngine[],
    options: {
      sampleRate: number;
      bars: number;
      tailSec: number;
      useMasterBus: boolean;
    }
  ): Promise<{ L: Float32Array; R: Float32Array; sampleRate: number }> {
    if (typeof OfflineAudioContext === "undefined") {
      throw new Error("OfflineAudioContext is not available in this environment");
    }
    const { sampleRate, bars: renderBars, tailSec, useMasterBus } = options;
    const endTick = renderBars * STUDIO_TICKS_PER_BAR;
    const secPerTick = this.secondsPerTick(this.bpm);
    const exactDurationSec = endTick * secPerTick + tailSec;
    const totalFrames = Math.max(128, Math.round(exactDurationSec * sampleRate));

    // 64-quantum silent pre-roll (8192 samples, ~170.7 ms at 48 kHz; sliced off before frame 0):
    // flushes AudioWorklet MessagePort patch + t=0 events AND lets WebAudio DynamicsCompressorNode
    // internal detector settle before beat 1 so Bar 1 matches copied/subsequent bars identically.
    const preRollFrames = 8192;
    const preRollSec = preRollFrames / sampleRate;
    const offline = new OfflineAudioContext(2, totalFrames + preRollFrames, sampleRate);
    const offlineMaster = useMasterBus
      ? createStudioMasterBus(offline, { connectToDestination: true, unityOut: true, trimDb: this.masterTrimDb })
      : null;
    const destination: AudioNode = offlineMaster ? offlineMaster.sum : offline.destination;

    const clones: { src: SY1TrackEngine; clone: SY1TrackEngine; events: StudioMidiEvent[] }[] = [];

    const offlinePriority = (e: StudioMidiEvent) =>
      e.type === "noteOff" ? 0 : e.type === "cc" ? 1 : e.type === "pitchBend" ? 2 : 3;

    for (const src of selectedTracks) {
      const clone = new SY1TrackEngine({
        id: src.id,
        name: src.name,
        machineId: src.machineId,
        presetId: src.presetId,
        volume: src.volume,
        pan: src.pan,
        midiChannel: src.midiChannel,
        forceHQ: true
      });
      clone.loadPatchSnapshot({ ...src.patch }, src.presetId, src.presetName, src.machineId);
      clone.syncTempo(this.bpm);
      clone.setAudible(true);
      await clone.attachAudio(offline, destination);

      const evs = src.events
        .filter((e) => e.tick >= 0 && e.tick < endTick)
        .map((e) => ({ ...e }))
        .sort((a, b) => a.tick - b.tick || offlinePriority(a) - offlinePriority(b));
      clones.push({ src, clone, events: evs });
    }

    interface TimelineBatch {
      suspendAt: number;
      actions: (() => void)[];
    }
    const batches: TimelineBatch[] = [{ suspendAt: 128 / sampleRate, actions: [] }];

    const immediateChanges = new Map<number, (() => void)[]>();
    for (const item of clones) {
      const openNotes = new Set<number>();
      let batchStartSec = preRollSec;
      let countInWindow = 0;

      for (const ev of item.events) {
        const at = preRollSec + ev.tick * secPerTick;
        if (ev.type === "pitchBend" || (ev.type === "cc" && ev.cc === 1)) {
          const key = Math.max(128 / sampleRate, Math.floor((at * sampleRate) / 128) * (128 / sampleRate));
          let list = immediateChanges.get(key);
          if (!list) {
            list = [];
            immediateChanges.set(key, list);
          }
          if (ev.type === "pitchBend") {
            list.push(() => item.clone.setPitchBend(ev.value));
          } else {
            list.push(() => item.clone.setModWheel(ev.value / 127));
          }
          continue;
        }

        const runEv = () => {
          if (ev.type === "noteOn") {
            item.clone.noteOn(ev.midi, ev.velocity, at);
            openNotes.add(ev.midi);
          } else if (ev.type === "noteOff") {
            item.clone.noteOff(ev.midi, at);
            openNotes.delete(ev.midi);
          } else if (ev.type === "cc" && ev.cc === 64) {
            item.clone.setSustainPedal(ev.value >= 64, at);
          }
        };

        if (countInWindow >= 180 && at > batchStartSec + 0.05) {
          batchStartSec = Math.max(preRollSec, at - 0.01);
          countInWindow = 0;
          batches.push({ suspendAt: batchStartSec, actions: [] });
        }
        batches[batches.length - 1].actions.push(runEv);
        countInWindow++;
      }

      // Close any notes left open at endTick
      const endAt = preRollSec + endTick * secPerTick;
      batches[batches.length - 1].actions.push(() => {
        if (item.clone.getSustainPedal()) item.clone.setSustainPedal(false, endAt);
        openNotes.forEach((m) => item.clone.noteOff(m, endAt));
        openNotes.clear();
      });
    }

    immediateChanges.forEach((actions, time) => {
      if (time <= preRollSec) {
        batches[0].actions.unshift(...actions);
      } else {
        batches.push({ suspendAt: time, actions });
      }
    });

    const maxSuspend = (totalFrames + preRollFrames - 128) / sampleRate;
    const sortedBatches = batches
      .filter((b) => b.suspendAt > 0 && b.suspendAt <= maxSuspend)
      .sort((a, b) => a.suspendAt - b.suspendAt);

    const deduped: TimelineBatch[] = [];
    for (const b of sortedBatches) {
      const qTime = Math.max(128 / sampleRate, Math.floor((b.suspendAt * sampleRate) / 128) * (128 / sampleRate));
      const last = deduped[deduped.length - 1];
      if (last && Math.abs(last.suspendAt - qTime) < 1e-6) {
        last.actions.push(...b.actions);
      } else {
        deduped.push({ suspendAt: qTime, actions: [...b.actions] });
      }
    }

    for (const b of deduped) {
      offline.suspend(b.suspendAt).then(async () => {
        for (const fn of b.actions) fn();
        await new Promise((r) => setTimeout(r, 25));
        await offline.resume();
      }).catch(() => {});
    }

    const rendered = await offline.startRendering();
    const rawL = rendered.getChannelData(0);
    const rawR = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rawL;
    const L = rawL.slice(preRollFrames, preRollFrames + totalFrames);
    const R = rawR.slice(preRollFrames, preRollFrames + totalFrames);

    clones.forEach((c) => c.clone.dispose());
    disposeStudioMasterBus(offlineMaster);
    return { L, R, sampleRate: rendered.sampleRate };
  }

  /**
   * Deterministically bounce the arrangement (default: full bar length) to an
   * uncompressed 24-bit stereo PCM WAV using OfflineAudioContext with real
   * isolated SY-1 AudioWorklet tracks and identical FX + StudioMasterBus.
   */
  async bounceSharedArrangementWav() {
    const project=this.exportSharedPlayback();
    const bpm=project.editableProject.bpm;
    const rate=getAudioCtxIfAny()?.sampleRate??48000;
    const frames=Math.ceil(project.editableProject.bars*4*60*rate/bpm);
    const audio=await renderSharedArrangement(project,rate,frames,{beat:0,bpm,playing:true});
    return {wav:encodeWav([[audio.getChannelData(0)],[audio.getChannelData(1)]],frames,rate),
      bpm, durationSec:audio.duration, sampleRate:rate};
  }

  async bounceArrangementWav(options: {
    sampleRate?: number;
    bars?: number;
    tailSec?: number;
  } = {}): Promise<StudioTake> {
    if(this.nativeSession)throw Error("Native WAV bounce is not available in this candidate");
    const sampleRate = options.sampleRate || getAudioCtxIfAny()?.sampleRate || 48000;
    const renderBars = Math.max(1, Math.min(STUDIO_MAX_BARS, Math.round(options.bars ?? this.bars)));
    const tailSec = Math.max(0, options.tailSec ?? 0);

    const anySolo = this.tracks.some((t) => t.solo);
    const audibleTracks = this.tracks.filter((t) => (anySolo ? t.solo : !t.mute));

    const { L, R, sampleRate: outRate } = await this.renderTracksOffline(audibleTracks, {
      sampleRate,
      bars: renderBars,
      tailSec,
      useMasterBus: true
    });
    const wav = encodeWav([[L], [R]], L.length, outRate);

    return {
      wav,
      sampleRate: outRate,
      durationSec: L.length / outRate,
      frames: L.length,
      bpm: this.bpm,
      kind: "bounce",
      createdAt: Date.now()
    };
  }

  /**
   * Render each track independently (sequentially, for low peak RAM) as genuine
   * uncompressed 24-bit Stereo PCM WAV stems, sample-aligned to frame 0 of the
   * arrangement with zero normalization or extra master compression.
   */
  async bounceTrackStemsWav(options: {
    sampleRate?: number;
    bars?: number;
    tailSec?: number;
    includeMuted?: boolean;
    onProgress?: (done: number, total: number, trackName: string) => void;
  } = {}): Promise<StudioStemTake[]> {
    if(this.nativeSession)throw Error("Native stem bounce is not available in this candidate");
    const sampleRate = options.sampleRate || getAudioCtxIfAny()?.sampleRate || 48000;
    const renderBars = Math.max(1, Math.min(STUDIO_MAX_BARS, Math.round(options.bars ?? this.bars)));
    const tailSec = Math.max(0, options.tailSec ?? 0);

    const anySolo = this.tracks.some((t) => t.solo);
    const targets = options.includeMuted
      ? [...this.tracks]
      : this.tracks.filter((t) => (anySolo ? t.solo : !t.mute));

    if (targets.length === 0) {
      throw new Error("No audible tracks to export as stems.");
    }

    const stems: StudioStemTake[] = [];
    const projSlug = slugifyFilename(this.projectName);
    const bpmTag = Math.round(this.bpm);

    for (let i = 0; i < targets.length; i++) {
      const track = targets[i];
      if (options.onProgress) options.onProgress(i, targets.length, track.name);

      const { L, R, sampleRate: outRate } = await this.renderTracksOffline([track], {
        sampleRate,
        bars: renderBars,
        tailSec,
        useMasterBus: false
      });
      const wav = encodeWav([[L], [R]], L.length, outRate);
      const trackSlug = slugifyFilename(track.name);
      const presetSlug = slugifyFilename(track.presetName);

      stems.push({
        wav,
        sampleRate: outRate,
        durationSec: L.length / outRate,
        frames: L.length,
        bpm: this.bpm,
        kind: "stem",
        createdAt: Date.now(),
        trackId: track.id,
        trackName: track.name,
        presetName: track.presetName,
        filename: `${projSlug}-${String(i + 1).padStart(2, "0")}-${trackSlug}-${presetSlug}-${bpmTag}bpm-24bit.wav`
      });
    }

    if (options.onProgress) options.onProgress(targets.length, targets.length, "Done");
    return stems;
  }

  /** Lightweight playhead position readout for 60 Hz rAF without allocating a full StudioTransportSnapshot. */
  getPlayheadPosition(): { currentTick: number; totalTicks: number; currentBar: number; currentBeat: number } {
    const totalTicks = this.getTotalTicks();
    const tick = this.getCurrentTick();
    const clampedTick = Math.max(0, Math.min(totalTicks, tick));
    const currentBar = Math.min(this.bars, Math.floor(clampedTick / STUDIO_TICKS_PER_BAR) + 1);
    const tickInBar = clampedTick % STUDIO_TICKS_PER_BAR;
    const currentBeat = Math.min(STUDIO_BEATS_PER_BAR, Math.floor(tickInBar / STUDIO_PPQ) + 1);
    return { currentTick: clampedTick, totalTicks, currentBar, currentBeat };
  }

  // ---------------------------------------------------------------- snapshot ---
  getTransportSnapshot(): StudioTransportSnapshot {
    const pos = this.getPlayheadPosition();
    const liveFrames = this.nativeAudioTake?.frames ?? this.recorder?.frames ?? 0;

    return {
      projectId: this.projectId,
      projectName: this.projectName,
      playing: this.playing,
      recording: this.recording,
      loopEnabled: this.loopEnabled,
      bars: this.bars,
      loopStartBar: this.loopStartBar,
      loopEndBar: this.loopEndBar,
      totalTicks: pos.totalTicks,
      bpm: this.bpm,
      currentTick: pos.currentTick,
      currentBar: pos.currentBar,
      currentBeat: pos.currentBeat,
      focusedTrackId: this.focusedTrackId,
      maxLiveSeconds: RECORDER_MAX_SECONDS,
      liveRecSeconds: this.nativeAudioTake?.rate ? liveFrames / this.nativeAudioTake.rate : this.recorder ? liveFrames / this.recorder.ctx.sampleRate : 0,
      liveRecBytes: liveFrames * (this.nativeAudioTake?6:STUDIO_LIVE_BYTES_PER_FRAME),
      maxLiveBytes: this.nativeAudioTake?.rate?Math.min(0xffffffff-36,this.nativeAudioTake.rate*1800*6):this.maxLiveRamBytes,
      liveRecWarning: this.liveRecWarning,
      hasLiveTake: !!(this.nativeLiveTake||this.lastLiveTake),
      liveTakeDurationSec: this.nativeLiveTake?.durationSec??this.lastLiveTake?.durationSec??0,
      recordingMode: this.recordingMode
    };
  }

  getTrackSnapshots(): StudioTrackSnapshot[] {
    return this.tracks.map((t) => t.getSnapshot());
  }

  dispose(): void {
    this.active=false;
    this.clearSharedStandby();
    this.metronome.dispose();
    void this.stop();
    this.nativeSession?.dispose();
    if (this.unsubMasterVol) {
      this.unsubMasterVol();
      this.unsubMasterVol = null;
    }
    if (this.unsubTempo) {
      this.unsubTempo();
      this.unsubTempo = null;
    }
    if (this.unsubAudioState) {
      this.unsubAudioState();
      this.unsubAudioState = null;
    }
    for (const t of this.tracks) t.dispose();
    disposeStudioMasterBus(this.masterBus);
    this.masterBus = null;
    this.stateListeners.clear();
    this.keyHighlightListener = null;
    this.dispatchObserver = null;
  }
}

export function createStudioEngine(opts?: StudioEngineOptions): SY1StudioEngine {
  return new SY1StudioEngine(opts);
}

/** Shared singleton for the web Studio UI (isolated from standalone SY-1 tempo/localStorage; never instantiated in AU/VST3 plugin mode). */
// Prefer the audio-clock scheduler on eligible tracks. Keep the existing
// fallback for unsupported transport, editing and recording configurations.
export const studioEngine = new SY1StudioEngine({
  isolatedTempo: true,
  finiteScoreExperiment: import.meta.env?.VITE_STUDIO_STABILITY_CANDIDATE !== '0',
});
