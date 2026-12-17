import { StudioGraphRetirement } from "./shared-studio-graph-retirement";
import { beatAtFrame, type RenderPosition } from "./shared-studio-clock";
import { createScalableStudioSession, STUDIO_INITIAL_QUALIFICATION_TTL_MS } from "../engine/shared/studio-node.mjs";
import { prepareStudioScore, STUDIO_SCORE_CAPACITY } from "../engine/shared/studio-wasm.mjs";
import { getMasterVolume, masterGainFor, onMasterVolumeChange } from "../engine/bus";
import type { SY1StudioEngine } from "./studio-engine";
import { STUDIO_PPQ } from "./types";
import { SharedDrumTake } from "./shared-drum-capture";

type Session = Awaited<ReturnType<typeof createScalableStudioSession>>;
type Graph = Awaited<ReturnType<Session["prepare"]>>;
type PlaybackProject = ReturnType<SY1StudioEngine["exportSharedPlayback"]>;
interface MidiReceipt extends RenderPosition { id: number }
interface AlignedPCM {
  id:number;frame:number;rate:number;mixerFrame:number;mixerId:number;gap:boolean;
  left:Float32Array;right:Float32Array;
}
interface Diagnostics { prePeak: number; outputPeak: number; renderLoad: number | null; quantum: number; overFrames: number; frameGaps: number; aligned?:AlignedPCM }

export interface StudioStartupTrace {
  userActivation: boolean | null;
  initialContextState: string | null;
  requestEpochMs: number;
  main: { label: string; ms: number }[];
  worker?: { label: string; epochMs: number; durationMs?: number }[];
  renderer?: { label: string; epochMs: number; frame: number }[];
}

export class SharedStudioTransport {
  private disposed = false;
  private running = false;
  private graph: Graph | null = null;
  private graphGain: GainNode | null = null;
  private previousCommand: ReturnType<SharedStudioTransport["command"]> | null = null;
  private cutoverFrame = 0;
  private readonly retired: StudioGraphRetirement<Graph>;
  private session: Session | null = null;
  private currentKey = "";
  private currentProject: PlaybackProject | null = null;
  private scoreId = 0;
  private commandId = 1000000;
  private retiming = false;
  private mixerKey = "";
  private transportKey = "";
  private poll: ReturnType<typeof setInterval> | null = null;
  private syncing = false;
  private changed = false;
  private transportRevision = 0;
  private isPausing = false;
  private pauseReceipt: ((p: RenderPosition | null) => void) | null = null;
  private midiId = 0;
  private readonly receipts = new Map<number, (position: MidiReceipt) => void>();
  readonly output: GainNode;
  readonly sequenceCapture=import.meta.env.VITE_MOWJ_SEQUENCE_CAPTURE==="1";
  private sequenceGraph:Graph|null=null;
  sequenceStartOrdinal:number|null=null;
  sequenceStopOrdinal:number|null=null;
  sequenceStartFrame:number|null=null;
  connectCaptureMarker(node:AudioWorkletNode):()=>void{
    const graph=this.graph;
    if(!this.sequenceCapture||!graph||this.disposed||this.retired.size||this.syncing||this.sequenceGraph)
      throw Error("Wait for the current Studio graph transition before recording.");
    graph.node.connect(node,1,1);
    this.sequenceGraph=graph;
    return ()=>{if(this.sequenceGraph===graph)this.sequenceGraph=null;try{graph.node.disconnect(node,1,1);}catch{}};
  }
  async armSequenceCapture(immediate:boolean):Promise<void>{
    if(!this.sequenceCapture||!this.sequenceGraph||this.sequenceGraph!==this.graph)
      throw Error("Studio sample sequence unavailable");
    await this.controlReceipt({type:"sequenceArm",immediate},"sequenceArmed");
  }
  position: RenderPosition = { beat: 0, frame: 0, cycle: 0, playing: false };
  diagnostics: Diagnostics | null = null;
  startFrame = 0;
  alignedPCM:AlignedPCM|null=null;
  startDiagnostics:{preparedMs:number;leadMs:number;queuedMs:number;appliedMs:number|null;warm:boolean;
    firstPcmMs:number|null;firstPcmFrame:number|null;firstPcmReceiptMs:number|null;baseLatencyMs:number;outputLatencyMs:number|null;
    mixerCommandId?:number;mixerAppliedFrame?:number;transportAppliedFrame?:number;trace?:StudioStartupTrace}|null=null;
  private startRequestedEpoch=0;
  private startRequestedAt=0;
  private startCommandId=0;
  private preparedSignature:string|null=null;
  private firstPreparationAt:number|null=null;
  private freshInitialPreparation():boolean{
    if(this.firstPreparationAt===null)return true;
    const age=Date.now()-this.firstPreparationAt;
    return age>=0&&age<=STUDIO_INITIAL_QUALIFICATION_TTL_MS;
  }
  initialRenewalDelay():number|null{
    if(this.firstPreparationAt===null)return null;
    return Math.max(0,this.firstPreparationAt+STUDIO_INITIAL_QUALIFICATION_TTL_MS-10000-Date.now());
  }
  async renewInitialStandby(project:PlaybackProject,tick:number):Promise<boolean>{
    const graph=this.graph,session=this.session,signature=this.signature(project,tick);
    if(this.disposed||!graph||!session||this.firstPreparationAt===null||this.preparedSignature!==signature)return false;
    const began=Date.now();
    const accepted=await session.renewPreparation(graph.report);
    if(!accepted||this.disposed||graph!==this.graph||this.preparedSignature!==signature)return false;
    this.firstPreparationAt=began;
    return this.freshInitialPreparation();
  }
  private readonly unsubscribeVolume: () => void;

  constructor(
    private readonly engine: SY1StudioEngine,
    private readonly context: AudioContext,
    private readonly onClock: (position: RenderPosition) => void,
    private readonly onError: (reason: unknown) => void,
    private readonly preview?: PlaybackProject,
    private readonly onPreparationError = onError
  ) {
    this.retired = new StudioGraphRetirement(context);
    this.output = context.createGain();
    this.output.gain.value = masterGainFor(getMasterVolume());
    this.output.connect(context.destination);
    this.unsubscribeVolume = onMasterVolumeChange(value =>
      this.output.gain.setTargetAtTime(masterGainFor(value), context.currentTime, .015));
  }

  private command(beat: number, playing: boolean) {
    const { bpm, loopEnabled: loop, loopStartBar, loopEndBar, bars } =
      this.preview?.editableProject ?? this.engine.getTransportSnapshot();
    const loopStart = (loopStartBar - 1) * 4, loopEnd = loopEndBar * 4, endBeat = bars * 4;
    if (loop && (beat < loopStart || beat >= loopEnd)) beat = loopStart;
    else if (beat >= endBeat && playing) beat = 0;
    return { type: "transport", beat, bpm, playing, loop, loopStart, loopEnd, endBeat };
  }

  async seek(tick: number, playing = this.running, delaySeconds = 0): Promise<number | null> {
    const graph = this.graph;
    if (!graph) throw Error("Shared Studio is preparing");
    const revision = ++this.transportRevision;
    const command = this.command(tick / STUDIO_PPQ, playing);
    let prepared;
    try { prepared = await graph.preparePosition(command); }
    catch (error) {
      if (this.disposed || graph !== this.graph || revision !== this.transportRevision) return null;
      throw error;
    }
    if (this.disposed || this.isPausing || graph !== this.graph || revision !== this.transportRevision) return null;
    this.running = playing;
    this.transportKey = this.controlKey();
    this.previousCommand = command;
    this.position = { ...this.position, beat: command.beat, cycle: 0, playing };
    const nowFrame = Math.ceil(this.context.currentTime * this.context.sampleRate);
    if ((!this.startFrame && playing) || delaySeconds > 0) {
      // Initial Play/Record is not a cross-graph cutover: let the render owner
      // choose a future frame AFTER it receives and stages the command.
      // The acknowledgement becomes the only count-in / MIDI / WAV anchor.
      const queued = await this.controlReceipt({
        ...prepared, confirmQueue:true,
        relativeFrames:Math.max(128,Math.ceil((delaySeconds+
          (this.engine.isRecording()||delaySeconds>0 ? .12 : this.engine.getRecordingSettings().metronome ? .010 : 0))*this.context.sampleRate)),
        notBeforeFrame:this.cutoverFrame
      },"transportQueued");
      if(this.disposed||this.isPausing||graph!==this.graph||revision!==this.transportRevision)return null;
      this.startFrame=queued.frame;
      if(this.startDiagnostics){
        this.startDiagnostics.queuedMs=performance.now()-this.startRequestedAt;
        this.startDiagnostics.leadMs=(queued.frame-(queued as RenderPosition & {queuedAtFrame?:number}).queuedAtFrame!)/this.context.sampleRate*1000;
        if(!Number.isFinite(this.startDiagnostics.leadMs))this.startDiagnostics.leadMs=delaySeconds*1000+(this.engine.isRecording()||delaySeconds>0?120:this.engine.getRecordingSettings().metronome?10:128/this.context.sampleRate*1000);
      }
    }else{
      const earliest = Math.max(this.startFrame, this.cutoverFrame);
      graph.node.port.postMessage(earliest > nowFrame ? { ...prepared, frame: earliest } : prepared);
    }
    return command.beat * STUDIO_PPQ;
  }

  createDrumTake(position?:RenderPosition,ids?:readonly string[]): SharedDrumTake | null {
    const command=this.previousCommand;
    if(!command||!this.currentProject)return null;
    const sources=this.currentProject.tracks.flatMap(track=>
      (!ids||ids.includes(track.trackId)) && "sharedDrumHits" in track && track.sharedDrumHits?.length?
        [{trackId:track.trackId,hits:track.sharedDrumHits}]:[]);
    if(!sources.length)return null;
    return new SharedDrumTake(sources,(position?.beat??command.beat)*STUDIO_PPQ,position?.frame??this.startFrame,
      command.loopStart*STUDIO_PPQ,(command.loop?command.loopEnd:command.endBeat)*STUDIO_PPQ,
      command.loop,command.bpm*STUDIO_PPQ/(60*this.context.sampleRate),position?.cycle??0);
  }

  setCapture(enabled:boolean):void {
    this.graph?.node.port.postMessage({type:"capture",enabled});
  }

  // A fast ARP edit followed by Record must not pin the stale pre-edit graph.
  async prepareArpCapture():Promise<void>{
    const matches=()=>{
      const project=this.currentProject,graph=this.graph;
      if(!project||!graph||this.syncing||this.isPausing||this.disposed)return false;
      const armed=this.engine.getTracks().filter(t=>t.armed);
      const targets=armed.length?armed:[this.engine.getFocusedTrack()];
      const keys=(patch:Record<string,unknown>)=>Object.entries(patch)
        .filter(([key])=>key.startsWith("arp")||key.startsWith("euc")||key==="hold")
        .sort(([a],[b])=>a.localeCompare(b));
      return targets.every(t=>{
        if(!graph.liveIndices.has(t.id))return false;
        if(t.isDrumTrack())return true;
        const current=project.tracks.find(x=>x.trackId===t.id);
        return !!current&&JSON.stringify(keys(current.nativePatch.patch))===JSON.stringify(keys(t.patch));
      });
    };
    if(matches())return;
    this.requestSync();
    for(let i=0;i<200;i++){
      if(matches())return;
      if(this.disposed||this.isPausing)break;
      await new Promise<void>(resolve=>setTimeout(resolve,20));
    }
    throw Error("The live ARP settings have not reached the audio engine; release the keys before recording.");
  }

  async confirmPosition():Promise<RenderPosition> {
    return this.controlReceipt({type:"clock"},"clock");
  }

  private controlReceipt(command:object,type:string):Promise<RenderPosition> {
    const graph=this.graph;
    if(!graph||this.disposed||this.isPausing)return Promise.reject(Error("Shared Studio transport unavailable"));
    const id=++this.commandId;
    if(type==="transportQueued")this.startCommandId=id;
    return new Promise((resolve,reject)=>{
      const receive=({data}:MessageEvent)=>{
        if(data?.type!==type||data.id!==id)return;
        cleanup();
        if(data.accepted===false)reject(Error(data.reason??"Studio control rejected"));
        else resolve(data);
      };
      const cleanup=()=>{
        clearTimeout(timer);
        graph.node.port.removeEventListener("message",receive);
        stopListening();
      };
      const timer=setTimeout(()=>{cleanup();reject(Error("Studio control was not acknowledged"));},1000);
      const stopListening=graph.onError((reason: string)=>{cleanup();reject(Error(reason));});
      graph.node.port.addEventListener("message",receive);
      graph.node.port.postMessage({...command,id});
    });
  }

  async prepareDrumPunchIn(ids:readonly string[],replace:boolean):Promise<void> {
    const graph=this.graph,current=this.currentProject,command=this.previousCommand;
    if(!graph||!current||!command||this.syncing||this.isPausing||this.disposed)
      throw Error("Wait for the current Studio edit to finish before recording.");
    const position=await this.confirmPosition();
    if(!position.playing)throw Error("Wait for the count-in to finish before punching in.");
    const selected=new Set(ids);
    // Match the old scheduler: capture a running Live Pattern without
    // starting it again. Otherwise insert a future score at a step boundary.
    const first=beatAtFrame(Math.ceil((this.context.currentTime+.12)*this.context.sampleRate), this.context.sampleRate, this.position, this.previousCommand)*STUDIO_PPQ;
    if(first<position.beat*STUDIO_PPQ)throw Error("Start the drum take after the next loop boundary.");
    const project={...current,tracks:current.tracks.map(track=>{
      if(!selected.has(track.trackId))return track;
      if(!graph.liveIndices.has(track.trackId))throw Error("Unfreeze the drum track before recording.");
      if("sharedDrumHits" in track&&track.sharedDrumHits?.length)return track;
      const score=this.engine.compileDrumPunchIn(track.trackId,track.events,first,replace);
      if(!score.hits.length)throw Error("No future drum hits fit before the arrangement end.");
      return {...track,events:score.events,sharedDrumHits:score.hits};
    })};
    if(graph!==this.graph||this.isPausing||this.disposed)throw Error("Studio graph changed during preparation");
    if(!await this.updateGraph(graph,project))throw Error("The running score cannot be edited safely; stop before recording this pattern.");
    this.currentProject=project;
    this.currentKey=this.projectKey(project);
  }

  async retimeDrumTake(bpm:number):Promise<RenderPosition> {
    const graph=this.graph,command=this.previousCommand;
    if(!graph||!command||this.retiming||this.disposed||this.isPausing)
      throw Error("Tempo change is not available during this transition.");
    if(graph.report.frozen)throw Error("Unfreeze the backing tracks before changing tempo during recording.");
    this.retiming=true;
    try {
      const position=await this.controlReceipt({type:"retime",bpm},"retimed");
      this.previousCommand={...command,bpm};
      this.position=position;
      return position;
    }finally{this.retiming=false;}
  }

  private controlKey(): string {
    const s = this.preview?.editableProject ?? this.engine.getTransportSnapshot();
    return JSON.stringify([s.bpm, s.loopEnabled, s.loopStartBar, s.loopEndBar, s.bars]);
  }

  private projectKey(project: PlaybackProject): string {
    return JSON.stringify([project.editableProject.id, project.editableProject.bpm, project.editableProject.bars,
      project.focusedTrackIndex,
      project.tracks.map(({ trackId, nativePatch, midiChannel, events, automation }) => [trackId, nativePatch, midiChannel, events, automation]),
      project.editableProject.tracks.map(track => [track.armed, track.freezeMode])]);
  }

  private topologyKey(project: PlaybackProject): string {
    return JSON.stringify([project.editableProject.id, project.editableProject.bpm, project.editableProject.bars,
      project.tracks.map(({ trackId, midiChannel }) => [trackId, midiChannel]),
      project.editableProject.tracks.map(({ armed, freezeMode }) => [armed, freezeMode])]);
  }

  private async updateGraph(graph: Graph, project: PlaybackProject): Promise<boolean> {
    const current = this.currentProject;
    if (!current || this.controlKey() !== this.transportKey ||
        this.topologyKey(current) !== this.topologyKey(project)) return false;
    const focus = project.tracks[project.focusedTrackIndex].trackId;
    if (current.focusedTrackIndex !== project.focusedTrackIndex && !graph.liveIndices.has(focus)) return false;
    const tracks: { track: number; events: Int32Array }[] = [];
    const parameters: { track: number; key: string; value: number }[] = [];
    let count = 0;
    for (const [index, track] of project.tracks.entries()) {
      const previous = current.tracks[index];
      // Automation lanes are immutable in a prepared graph; a score edit
      // must never acknowledge a graph with stale automation.
      if(JSON.stringify(track.automation)!==JSON.stringify(previous.automation))return false;
      const live = graph.liveIndices.get(track.trackId);
      const { patch, preset, ...configuration } = track.nativePatch;
      const { patch: oldPatch, preset: oldPreset, ...oldConfiguration } = previous.nativePatch;
      if (JSON.stringify(configuration) !== JSON.stringify(oldConfiguration) ||
          (preset !== oldPreset && preset !== "custom")) return false;
      for (const key of new Set([...Object.keys(patch), ...Object.keys(oldPatch)])) {
        const value = patch[key];
        if (value === oldPatch[key]) continue;
        // A changed base under an immutable device lane requires re-preparation.
        if(Object.hasOwn(track.automation??{},"instrument:"+key)||Object.hasOwn(track.automation??{},"fx:"+key))return false;
        if (live === undefined || typeof value !== "number" || !Number.isFinite(value) ||
            parameters.length === 256) return false;
        parameters.push({ track: live, key, value });
      }
      if (JSON.stringify(track.events) === JSON.stringify(previous.events)) continue;
      count += track.events.length;
      if (live === undefined || count > STUDIO_SCORE_CAPACITY ||
          previous.events.length > STUDIO_SCORE_CAPACITY) return false;
      tracks.push({ track: live, events: prepareStudioScore(track.events) });
    }
    if (!tracks.length && !parameters.length) return true;
    const id = ++this.scoreId;
    return new Promise((resolve, reject) => {
      const receive = ({ data }: MessageEvent) => {
        if (data?.type !== "scoreApplied" || data.id !== id) return;
        cleanup();
        resolve(data.accepted === true);
      };
      const cleanup = () => {
        clearTimeout(timer);
        graph.node.port.removeEventListener("message", receive);
        stopListening();
      };
      const fail = (reason: string) => {
        cleanup();
        reject(Error(reason));
      };
      const timer = setTimeout(() => fail("Shared Studio edit was not acknowledged"), 1000);
      const stopListening = graph.onError(fail);
      graph.node.port.addEventListener("message", receive);
      graph.node.port.postMessage({ type: "score", id, tracks, parameters }, tracks.map(track => track.events.buffer));
    });
  }

  private signature(project:PlaybackProject,_tick:number):string{
    return JSON.stringify([this.controlKey(),this.projectKey(project)]);
  }
  matchesPrepared(project:PlaybackProject,tick:number):boolean{
    return !this.disposed&&!!this.graph&&this.freshInitialPreparation()&&
      (this.firstPreparationAt===null||this.session?.isPreparationCurrent(this.graph.report)===true)&&
      this.preparedSignature===this.signature(project,tick);
  }
  async refreshStandby(project:PlaybackProject,tick:number):Promise<boolean>{
    if(this.matchesPrepared(project,tick))return true;
    if (this.firstPreparationAt !== null) {
      const signature = this.signature(project, tick);
      if (this.preparedSignature === signature) return this.renewInitialStandby(project, tick);
      // Qualify the edited workload in the existing session. Its worker,
      // compiled module, oscillator tables and unaffected freeze pages are reusable.
      const began = Date.now();
      if (!await this.replace(project, tick, true) || this.disposed ||
          this.session?.isPreparationCurrent(this.graph!.report) !== true) return false;
      this.firstPreparationAt = began;
      this.preparedSignature = signature;
      this.transportKey = this.controlKey();
      return this.freshInitialPreparation();
    }
    const graph=this.graph;
    if(!graph||this.disposed||!this.preparedSignature||this.syncing)return false;
    if(!await this.updateGraph(graph,project)||this.disposed||graph!==this.graph)return false;
    this.currentProject=project;this.currentKey=this.projectKey(project);
    this.preparedSignature=this.signature(project,tick);
    return true;
  }
  async prepareStandby(project:PlaybackProject,tick:number):Promise<void>{
    const signature=this.signature(project,tick),controls=this.controlKey();
    this.firstPreparationAt=Date.now();
    await this.prepareGraph(project,tick,true);
    if(!this.disposed&&this.graph){this.preparedSignature=signature;this.transportKey=controls;}
  }
  async parkForReuse(tick:number):Promise<boolean>{
    const graph=this.graph,project=this.currentProject;
    if(!graph||!project||this.disposed||this.syncing||this.retired.size||
      this.controlKey()!==this.transportKey||this.position.playing)return false;
    if(this.poll){clearInterval(this.poll);this.poll=null;}
    this.isPausing=false;this.running=false;this.changed=false;this.receipts.clear();
    try{await this.controlReceipt({type:"park"},"parked");}catch{return false;}
    if(this.disposed||graph!==this.graph)return false;
    this.startFrame=0;this.previousCommand=null;this.cutoverFrame=0;
    // The parked acknowledgement follows all previous diagnostic replies.
    // Do not expose the prior playback's peak as evidence of a new start.
    this.diagnostics=null;
    this.preparedSignature=this.signature(project,tick);this.mixerKey="";
    return true;
  }
  private async prepareGraph(project:PlaybackProject,tick:number,parked=false,mark?: (label:string)=>void):Promise<void>{
    const session = await createScalableStudioSession(this.context, "./shared-studio/", {
      allowRunning: true, measureCapacity: true,
      reusePreparation: import.meta.env.VITE_MOWJ_IPAD_PREVIEW === "1",
      sharedPreparation: import.meta.env.VITE_MOWJ_SHARED_PREPARATION === "1"
    },mark);
    if(this.disposed){session.dispose();return;}
    this.session=session;
    await this.replace(project,tick,parked,mark);
  }
  async start(tick: number, delaySeconds: number, beforePlay?: () => Promise<void>,
    requestedAt=performance.now(),requestedEpoch=Date.now(),trace?:StudioStartupTrace): Promise<void> {
    this.startRequestedAt=requestedAt;this.startRequestedEpoch=requestedEpoch;
    const warm=!!this.graph&&!!this.preparedSignature;
    if(warm&&(!this.freshInitialPreparation()||
       this.firstPreparationAt!==null&&this.session?.isPreparationCurrent(this.graph!.report)!==true))
      throw Error("Studio initial preparation expired or invalidated");
    this.diagnostics=null;
    this.alignedPCM=null;
    this.startDiagnostics={preparedMs:0,leadMs:0,queuedMs:0,appliedMs:null,warm,
      firstPcmMs:null,firstPcmFrame:null,firstPcmReceiptMs:null,baseLatencyMs:this.context.baseLatency*1000,
      outputLatencyMs:Number.isFinite(this.context.outputLatency)?this.context.outputLatency*1000:null};
    const mark=trace?(label:string)=>trace.main.push({label,ms:performance.now()-requestedAt}):undefined;
    if(trace)this.startDiagnostics.trace=trace;
    if(!warm)await this.prepareGraph(this.preview??this.engine.exportSharedPlayback(),tick,false,mark);
    this.preparedSignature=null;
    this.firstPreparationAt=null;
    this.startDiagnostics.preparedMs=performance.now()-this.startRequestedAt;
    if (this.disposed) return;
    await beforePlay?.();
    if (this.disposed) return;
    this.setCapture(this.engine.isRecording()&&!this.preview);
    if(!this.preview&&this.graph){
      const mixer={...this.engine.exportNativeMixer(),focusedTrackIndex:this.engine.getTracks().indexOf(this.engine.getFocusedTrack())};
      const id=++this.commandId;
      this.startDiagnostics.mixerCommandId=id;
      this.graph.node.port.postMessage({type:"mixer",payload:mixer,id});
      this.mixerKey=JSON.stringify(mixer);
    }
    mark?.("scheduleStart");
    await this.seek(tick, true, delaySeconds);
    mark?.("scheduleReceipt");
    if (!this.startFrame) this.startFrame = Math.ceil(this.context.currentTime * this.context.sampleRate);
    if (this.disposed) return;
    let polls = 0;
    this.poll = setInterval(() => {
      this.graph?.node.port.postMessage({ type: "clock" });
      if (++polls % 5 === 0) this.graph?.node.port.postMessage({ type: "diagnostics" });
      if (this.changed && this.graph && this.context.currentTime * this.context.sampleRate >= this.cutoverFrame &&
          !this.engine.hasSharedLiveNotes(this.graph.liveIndices)) this.requestSync();
    }, 40);
    this.requestSync();
  }

  private queueCutover(graph: Graph, command: object, frame: number): Promise<boolean> {
    return new Promise(resolve => {
      const receive = ({ data }: MessageEvent) => {
        if (data?.type === "transportQueued" && data.frame === frame) finish(data.accepted === true);
      };
      const finish = (accepted: boolean) => {
        clearTimeout(timer);
        graph.node.port.removeEventListener("message", receive);
        stopListening();
        resolve(accepted);
      };
      const timer = setTimeout(() => finish(false), 350);
      const stopListening = graph.onError(() => finish(false));
      graph.node.port.addEventListener("message", receive);
      graph.node.port.postMessage({ ...command, frame, confirmQueue: true });
    });
  }

  private async replace(project: PlaybackProject, tick: number, parked=false, mark?: (label:string)=>void): Promise<boolean> {
    const session = this.session;
    if (!session || (parked && this.running)) return false;
    const revision = this.transportRevision;
    const controlKey = this.controlKey();
    const command = this.command(tick / STUDIO_PPQ, false);
    const frames = Math.ceil(command.endBeat * 60 * this.context.sampleRate / command.bpm);
    const tracks = project.editableProject.tracks;
    const liveIds = tracks.filter(track => track.freezeMode === "live").map(track => track.id);
    const freezeIds = tracks.filter(track => track.freezeMode === "frozen").map(track => track.id);
    const next = await session.prepare(project, command.bpm, frames, { paged: true, liveIds, freezeIds },
      { initialTransport: command, monitor: true, parked, profileStartup: !!mark,
        sequenceCapture:this.sequenceCapture,
        profileMixer:typeof location!=="undefined"&&new URLSearchParams(location.search).has("mixerProfile") },mark,mark ? (timings: StudioStartupTrace["worker"]) => {
        if(this.startDiagnostics?.trace)this.startDiagnostics.trace.worker=timings;
      } : undefined);
    try {
      const setup=await next.ready;
      if(mark&&setup&&this.startDiagnostics?.trace)this.startDiagnostics.trace.renderer=setup;
      mark?.("rendererReadyReceipt");
      if (this.disposed || this.isPausing) return false;
      const previous = this.graph;
      const previousGain = this.graphGain;
      let cutover = 0;
      let drainOutgoing = false;
      if (parked && (this.running || revision !== this.transportRevision || this.controlKey() !== controlKey)) return false;
      if (previous && !parked) {
        if (this.sequenceGraph||this.engine.hasSharedLiveNotes(previous.liveIndices) || this.engine.isRecording() ||
            revision !== this.transportRevision || this.controlKey() !== controlKey ||
            (this.running && !this.position.playing)) return false;
        const rate = this.context.sampleRate;
        cutover = Math.ceil((this.context.currentTime + 0.2) * rate);
        const beat = beatAtFrame(cutover, this.context.sampleRate, this.position, this.previousCommand);
        if (this.running && !command.loop && beat >= command.endBeat) return false;
        const resume = this.command(beat, this.running);
        const prepared = await next.preparePosition(resume);
        if (!await this.queueCutover(next, prepared, cutover) || this.disposed || this.isPausing ||
            this.engine.hasSharedLiveNotes(previous.liveIndices) ||
            this.sequenceGraph || this.engine.isRecording() || revision !== this.transportRevision ||
            this.controlKey() !== controlKey || this.context.currentTime * rate + 512 >= cutover) return false;
        this.previousCommand = resume;
        this.transportKey = controlKey;
        if (previous.report.frozen === 0 && this.retired.size === 0 &&
            previous.report.live + next.report.live <= 4) {
          drainOutgoing = await this.queueCutover(previous, { type: "retire" }, cutover);
          if (this.disposed) return false;
        }
      }
      const gain = this.context.createGain();
      gain.gain.value = previous && !parked ? 0 : 1;
      next.node.port.addEventListener("message", ({ data }) => {
        if (this.graph !== next) return;
        if (data?.type === "clock") {
          if (data.frame < cutover) return;
          this.position = data;
          if (!this.isPausing) this.onClock(data);
        } else if(data?.type==="transportApplied"&&data.id===this.startCommandId&&data.playing){
          if(this.startDiagnostics){
            this.startDiagnostics.appliedMs=performance.now()-this.startRequestedAt;
            this.startDiagnostics.transportAppliedFrame=data.frame;
          }
        } else if(data?.type==="mixerApplied"&&data.id===this.startDiagnostics?.mixerCommandId){
          if(this.startDiagnostics)this.startDiagnostics.mixerAppliedFrame=data.frame;
        } else if(data?.type==="firstPlaybackPCM"&&data.id===this.startCommandId){
          if(this.startDiagnostics){
            this.startDiagnostics.firstPcmFrame=data.frame;
            this.startDiagnostics.firstPcmMs=Math.max(0,data.epochMs-this.startRequestedEpoch);
            this.startDiagnostics.firstPcmReceiptMs=performance.now()-this.startRequestedAt;
          }
        } else if (data?.type === "transportApplied" && data.id === 0) {
          this.position = { ...data, playing: false };
          this.pauseReceipt?.(this.position);
        } else if(data?.type==="sequenceStarted"||data?.type==="sequenceStopped"){
          if(!Number.isSafeInteger(data.ordinal)||data.ordinal<0||!Number.isSafeInteger(data.frame)||data.frame<0){
            this.onError(Error("Invalid renderer capture boundary"));return;
          }
          if(data.type==="sequenceStarted"){
            if(this.sequenceStartOrdinal!==null){this.onError(Error("Repeated renderer capture start"));return;}
            this.sequenceStartOrdinal=data.ordinal;this.sequenceStartFrame=data.frame;
          }else{
            if(this.sequenceStopOrdinal!==null){this.onError(Error("Repeated renderer capture stop"));return;}
            this.sequenceStopOrdinal=data.ordinal;
          }
        } else if (data?.type === "performanceCaptured") {
          if(!(data.data instanceof Float64Array)||data.data.length%8||!Number.isFinite(data.firstFrame)){
            this.onError(Error("Malformed Studio performance trace"));return;
          }
          if(!this.engine.isRecording())return;
          const byIndex=new Map<number,string>();
          for(const [id,index] of next.liveIndices)byIndex.set(index,id);
          const batch=[];
          for(let i=0;i<data.data.length;i+=8){
            const [index,tick,cycle,offset,status,a,b,arp]=data.data.subarray(i,i+8);
            const trackId=byIndex.get(index);
            if(trackId===undefined||![tick,cycle,offset,status,a,b,arp].every(Number.isFinite)){
              this.onError(Error("Invalid Studio performance trace"));return;
            }
            batch.push({trackId,tick,cycle,frame:data.firstFrame+offset,status,a,b,arp:arp===1});
          }
          // Native rendering visits tracks in track order. Sort by the actual
          // sample so loop seams and cross-track input are committed in order.
          batch.sort((a,b)=>a.frame-b.frame);
          this.engine.captureSharedPerformance(batch,this.context.sampleRate);
        } else if (data?.type === "midiApplied") {
          const receipt = this.receipts.get(data.id);
          this.receipts.delete(data.id);
          receipt?.(data);
        } else if (data?.type === "diagnostics") {
          this.diagnostics = data;
          if(data.aligned?.id===this.startCommandId)this.alignedPCM=data.aligned;
          session.observePreparation(data, next.report);
        }
      });
      next.onError((reason: string) => {
        session.invalidatePreparation();
        if (this.graph === next) this.onError(Error(reason));
      });
      this.receipts.clear();
      this.graph = next;
      this.graphGain = gain;
      this.cutoverFrame = cutover;
      next.node.connect(gain);
      gain.connect(this.output);
      if (previous && parked) {
        previous.dispose();
        previousGain?.disconnect();
      } else if (previous && previousGain) {
        const rate = this.context.sampleRate;
        const start = cutover / rate, end = (cutover + Math.ceil(rate * 0.008)) / rate;
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(1, drainOutgoing ? start + 0.012 : end);
        if (drainOutgoing) this.retired.schedule(previous, previousGain, start + 3);
        else {
          previousGain.gain.setValueAtTime(1, start);
          previousGain.gain.linearRampToValueAtTime(0, end);
          this.retired.schedule(previous, previousGain, end);
        }
      }
      this.currentKey = this.projectKey(project);
      this.currentProject = project;
      this.mixerKey = "";
      return true;
    } finally {
      if (next !== this.graph) next.dispose();
    }
  }

  requestSync(): void {
    if (this.preview) return;
    this.changed = true;
    if (this.syncing || !this.graph || this.disposed || this.isPausing) return;
    this.syncing = true;
    queueMicrotask(() => { void this.sync(); });
  }

  private async sync(): Promise<void> {
    try {
      while (this.changed && this.graph && !this.disposed && !this.isPausing) {
        this.changed = false;
        // A take keeps the captured arrangement stable until it is committed.
        if (!this.engine.isRecording()) {
          const project = this.engine.exportSharedPlayback();
          const key = this.projectKey(project);
          if (key !== this.currentKey) {
            if (this.context.currentTime * this.context.sampleRate < this.cutoverFrame) {
              this.changed = true;
              break;
            }
            try {
              if (await this.updateGraph(this.graph, project)) {
                if (this.disposed || this.isPausing) break;
                this.currentKey = key;
                this.currentProject = project;
              } else if (this.disposed || this.isPausing) break;
              else if (this.engine.hasSharedLiveNotes(this.graph.liveIndices) ||
                       !await this.replace(project, this.position.beat * STUDIO_PPQ)) {
                this.changed = true;
                break;
              }
            } catch (reason) {
              this.session?.invalidatePreparation();
              if (!this.disposed) this.onPreparationError(reason);
              break;
            }
          }
          if (this.controlKey() !== this.transportKey) {
            await this.seek(this.position.beat * STUDIO_PPQ);
          }
        }
        const mixer = { ...this.engine.exportNativeMixer(),
          focusedTrackIndex: this.engine.getTracks().indexOf(this.engine.getFocusedTrack()) };
        const key = JSON.stringify(mixer);
        if (key !== this.mixerKey && this.graph) {
          this.graph.node.port.postMessage({ type: "mixer", payload: mixer });
          this.mixerKey = key;
        }
      }
    } catch (reason) { if (!this.disposed) this.onError(reason); }
    finally { this.syncing = false; }
  }

  midi(trackId: string, status: number, a: number, b: number, receipt?: (p: MidiReceipt) => void): void {
    const graph = this.graph;
    if (!graph || this.disposed || this.isPausing) return;
    // A project edit can reorder tracks before its graph reaches publication.
    const track = graph.liveIndices.get(trackId);
    if (track === undefined) return;
    const id = receipt ? ++this.midiId : undefined;
    if (id !== undefined) {
      if (this.receipts.size >= 1024) { this.onError(Error("Shared Studio MIDI acknowledgments overflow")); return; }
      this.receipts.set(id, receipt!);
    }
    const frame = this.context.currentTime * this.context.sampleRate < this.cutoverFrame ? this.cutoverFrame : undefined;
    graph.node.port.postMessage({ type: "midi", track, status, a, b, ui: true, id, frame });
  }

  async pause(): Promise<RenderPosition | null> {
    this.isPausing = true;
    const graph = this.graph;
    const now = this.context.currentTime * this.context.sampleRate;
    if (!graph || this.disposed || this.context.state !== "running" || now < this.startFrame) return null;
    const command = this.command(this.position.beat, false);
    return new Promise(resolve => {
      const finish = (position: RenderPosition | null) => {
        clearTimeout(timer);
        this.pauseReceipt = null;
        resolve(position);
      };
      const timer = setTimeout(() => finish(null), 300);
      this.pauseReceipt = finish;
      // Choose the pause boundary after receipt, on the render owner. Do not
      // guess how long the browser will take to deliver an absolute deadline.
      graph.node.port.postMessage({ ...command, id: 0, useCurrentBeat: true,
        relativeFrames:512, notBeforeFrame:this.cutoverFrame });
    });
  }

  panic(): void { this.graph?.node.port.postMessage({ type: "panic" }); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.poll) clearInterval(this.poll);
    this.receipts.clear();
    this.pauseReceipt?.(null);
    this.session?.dispose();
    this.graph = null;
    this.graphGain?.disconnect();
    this.graphGain = null;
    this.retired.clear();
    this.unsubscribeVolume();
    this.output.disconnect();
  }
}
