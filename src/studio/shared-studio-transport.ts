import { createScalableStudioSession } from "../engine/shared/studio-node.mjs";
import { getMasterVolume, masterGainFor, onMasterVolumeChange } from "../engine/bus";
import type { SY1StudioEngine } from "./studio-engine";
import { STUDIO_PPQ } from "./types";

type Session = Awaited<ReturnType<typeof createScalableStudioSession>>;
type Graph = Awaited<ReturnType<Session["prepare"]>>;
type PlaybackProject = ReturnType<SY1StudioEngine["exportSharedPlayback"]>;
interface RenderPosition { beat: number; frame: number; cycle: number; playing: boolean }
interface MidiReceipt extends RenderPosition { id: number }
interface Diagnostics { prePeak: number; outputPeak: number; renderLoad: number | null; quantum: number; overFrames: number; frameGaps: number }

export class SharedStudioTransport {
  private disposed = false;
  private running = false;
  private graph: Graph | null = null;
  private session: Session | null = null;
  private currentKey = "";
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
  position: RenderPosition = { beat: 0, frame: 0, cycle: 0, playing: false };
  diagnostics: Diagnostics | null = null;
  startFrame = 0;
  private readonly unsubscribeVolume: () => void;

  constructor(
    private readonly engine: SY1StudioEngine,
    private readonly context: AudioContext,
    private readonly onClock: (position: RenderPosition) => void,
    private readonly onError: (reason: unknown) => void,
    private readonly preview?: PlaybackProject
  ) {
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
    const prepared = await graph.preparePosition(command);
    if (this.disposed || this.isPausing || graph !== this.graph || revision !== this.transportRevision) return null;
    this.running = playing;
    this.transportKey = this.controlKey();
    this.position = { ...this.position, beat: command.beat, cycle: 0, playing };
    const nowFrame = Math.ceil(this.context.currentTime * this.context.sampleRate);
    if (delaySeconds > 0) this.startFrame = nowFrame + Math.ceil(delaySeconds * this.context.sampleRate);
    graph.node.port.postMessage(this.startFrame > nowFrame ? { ...prepared, frame: this.startFrame } : prepared);
    return command.beat * STUDIO_PPQ;
  }

  private controlKey(): string {
    const s = this.preview?.editableProject ?? this.engine.getTransportSnapshot();
    return JSON.stringify([s.bpm, s.loopEnabled, s.loopStartBar, s.loopEndBar, s.bars]);
  }

  private projectKey(project: PlaybackProject): string {
    return JSON.stringify([project.editableProject.id, project.editableProject.bpm, project.editableProject.bars,
      project.tracks.length > 4 ? project.focusedTrackIndex : 0,
      project.tracks.map(({ trackId, nativePatch, midiChannel, events }) => [trackId, nativePatch, midiChannel, events]),
      project.editableProject.tracks.map(track => [track.armed, track.freezeMode])]);
  }

  async start(tick: number, delaySeconds: number): Promise<void> {
    const session = await createScalableStudioSession(this.context, "./shared-studio/", { allowRunning: true });
    if (this.disposed) { session.dispose(); return; }
    this.session = session;
    await this.replace(this.preview ?? this.engine.exportSharedPlayback(), tick);
    if (this.disposed) return;
    await this.seek(tick, true, delaySeconds);
    if (!this.startFrame) this.startFrame = Math.ceil(this.context.currentTime * this.context.sampleRate);
    if (this.disposed) return;
    let polls = 0;
    this.poll = setInterval(() => {
      this.graph?.node.port.postMessage({ type: "clock" });
      if (++polls % 5 === 0) this.graph?.node.port.postMessage({ type: "diagnostics" });
    }, 40);
    this.requestSync();
  }

  private async replace(project: PlaybackProject, tick: number) {
    const session = this.session;
    if (!session) return;
    const command = this.command(tick / STUDIO_PPQ, false);
    const frames = Math.ceil(command.endBeat * 60 * this.context.sampleRate / command.bpm);
    const tracks = project.editableProject.tracks;
    const liveIds = tracks.filter(track => track.freezeMode === "live").map(track => track.id);
    const freezeIds = tracks.filter(track => track.freezeMode === "frozen").map(track => track.id);
    const next = await session.prepare(project, command.bpm, frames, { paged: true, liveIds, freezeIds },
      { initialTransport: command, monitor: true });
    try {
      await next.ready;
      if (this.disposed || this.isPausing) return;
      const previous = this.graph;
      if (previous) {
        const resume = this.command(this.position.beat, this.running);
        const prepared = await next.preparePosition(resume);
        if (this.disposed || this.isPausing) return;
        next.node.port.postMessage(prepared);
      }
      next.node.port.addEventListener("message", ({ data }) => {
        if (this.graph !== next) return;
        if (data?.type === "clock") {
          this.position = data;
          if (!this.isPausing) this.onClock(data);
        } else if (data?.type === "transportApplied" && data.id === 0) {
          this.position = { ...data, playing: false };
          this.pauseReceipt?.(this.position);
        } else if (data?.type === "midiApplied") {
          const receipt = this.receipts.get(data.id);
          this.receipts.delete(data.id);
          receipt?.(data);
        } else if (data?.type === "diagnostics") {
          this.diagnostics = data;
        }
      });
      next.onError((reason: string) => { if (this.graph === next) this.onError(Error(reason)); });
      previous?.dispose();
      this.receipts.clear();
      this.graph = next;
      next.node.connect(this.output);
      this.currentKey = this.projectKey(project);
      this.mixerKey = "";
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
          if (this.projectKey(project) !== this.currentKey) {
            await this.replace(project, this.position.beat * STUDIO_PPQ);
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

  midi(track: number, status: number, a: number, b: number, receipt?: (p: MidiReceipt) => void): void {
    const id = receipt ? ++this.midiId : undefined;
    if (!this.graph || this.disposed || this.isPausing) return;
    if (id !== undefined) {
      if (this.receipts.size >= 1024) { this.onError(Error("Shared Studio MIDI acknowledgments overflow")); return; }
      this.receipts.set(id, receipt!);
    }
    this.graph.node.port.postMessage({ type: "midi", track, status, a, b, ui: true, id });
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
      // Leave at least one render block for queued live MIDI before the pause boundary.
      graph.node.port.postMessage({ ...command, id: 0, useCurrentBeat: true, frame: Math.ceil(now) + 512 });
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
    this.unsubscribeVolume();
    this.output.disconnect();
  }
}
