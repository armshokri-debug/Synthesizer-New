/**
 * MOWJ STUDIO — explicit transport state machine.
 *
 * The Studio engine currently keeps the transport's intent in loose booleans and
 * promises (`playing`, `recording`, `preparingRecord`, `finalizingRecord`,
 * `sharedPreparing`, `sharedStopping`, `countInStart/End`, `transportEpoch`).
 * Those flags are read and written from `play`, `playShared`, `record`, `stop`,
 * `finishStop`, `pause`, `togglePlayback`, `seekToTick` and the standby
 * scheduler, so the legal command set at any moment is only implied by the code
 * that happens to run first.
 *
 * This module owns that knowledge as a pure, synchronous reducer with no audio,
 * no DOM and no timers: it answers which command is legal now, which side
 * effects must run and in which order, and which asynchronous completion is
 * still the current one. The engine keeps every audio responsibility (clock
 * anchoring, graph preparation, capture, WAV finalization) and performs the
 * returned actions.
 *
 * Ordering contract
 * -----------------
 * Every command that starts, stops or invalidates a run allocates a new `epoch`.
 * Asynchronous work carries the epoch it was issued under, and a completion
 * whose epoch is no longer current is dropped instead of restarting playback.
 * That is the single rule behind three reported failures:
 *
 * - a Play accepted while a Stop receipt is in flight must start once that
 *   receipt settles, never before the graph is free;
 * - a newer Stop must cancel that queued Play instead of letting it restart the
 *   audio after the user has already stopped;
 * - a Stop during count-in must not finalize a take that never opened.
 *
 * User activation
 * ---------------
 * A Play or Record is only accepted in a browser gesture. When it is accepted
 * behind another command, `unlock-audio` is still returned in that same
 * decision, so the unlock can never be deferred out of the gesture.
 *
 * Mapping to the current engine flags (for the adoption step)
 * -----------------------------------------------------------
 * | Phase      | Engine today                                                        |
 * | ---------- | ------------------------------------------------------------------- |
 * | `stopped`  | no run, no receipt, no pending preparation                          |
 * | `preparing`| `sharedPreparing` / `preparingRecord` / `preparingFiniteScores`      |
 * | `countIn`  | `countInEnd !== null` and the render clock has not reached it yet     |
 * | `playing`  | `playing && !recording`                                              |
 * | `recording`| `recording` (capture boundary open)                                 |
 * | `stopping` | `sharedStopping` / `finalizingRecord` (a receipt is outstanding)     |
 *
 * This file deliberately has no import: the same rules can be mirrored by the
 * C++ core and the worklet without dragging the web Studio into them.
 */

/** Transport phases. `countIn` and `stopping` are explicit because both own
 * pending work that a command must not silently discard. */
export type TransportPhase =
  | "stopped"
  | "preparing"
  | "countIn"
  | "playing"
  | "recording"
  | "stopping";

export type TransportCommand = "play" | "record" | "pause" | "stop" | "seek" | "toggle";

/** Work the caller performs, in the returned order. */
export type TransportAction =
  /** Unlock or resume the AudioContext inside the current user gesture. */
  | "unlock-audio"
  /** Asynchronous preparation: standby graph refresh or buffered score build. */
  | "prepare"
  /** The context exists but is suspended; resume before anchoring the clock. */
  | "resume-context"
  /** Anchor the authoritative render clock at the accepted position. */
  | "start-clock"
  /** Schedule the count-in clicks; capture stays closed until the anchor. */
  | "start-count-in"
  /** Open the MIDI/WAV capture boundary at the anchor, excluding count-in. */
  | "start-capture"
  /** Close the take at the stop position; the caller finalizes asynchronously. */
  | "finalize-take"
  /** Cancel scheduled events that are still in the future at the stop point. */
  | "cancel-future-events"
  /** Return the musical position to the start of the project. */
  | "rewind"
  /** Pause keeps the musical position instead of rewinding it. */
  | "hold-position"
  /** Move the playhead; only while the clock is stopped or running. */
  | "seek";

/** Why a command was not accepted. A refusal never mutates the state. */
export type TransportRefusal =
  /** A command of the same kind already owns the current preparation. */
  | "in-flight"
  /** The completion belongs to an outdated epoch and has been discarded. */
  | "stale"
  /** The command is not legal in the current phase. */
  | "illegal";

export interface TransportRequest {
  /** Musical position reported by the caller, in studio ticks. */
  tick?: number;
  /** Start recording together with the run (Record from stopped). */
  record?: boolean;
  /** Count-in length in beats for a recording start; ignored for plain Play. */
  countInBeats?: number;
  /** Target position for a seek, in studio ticks. */
  seekTick?: number;
}

export interface TransportState {
  phase: TransportPhase;
  /** Allocated by every start, stop, pause and invalidation. */
  epoch: number;
  /** Musical position in studio ticks. */
  tick: number;
  /** A recording is armed: the capture boundary belongs to this run. */
  recordIntent: boolean;
  /** Count-in length of the run being prepared, in beats. */
  countInBeats: number;
  /**
   * Epoch a Play was accepted under while a Stop receipt was still in flight.
   * The Play is dropped when the epoch has moved on.
   */
  pendingPlayEpoch: number | null;
}

export interface TransportDecision {
  state: TransportState;
  /** Actions to perform, in order. Empty when the command was refused. */
  actions: TransportAction[];
  /** `null` when the command was accepted or is a no-op. */
  refusal: TransportRefusal | null;
}

/** Transport outcomes the engine reports back after asynchronous work. */
export type TransportOutcome = "ready" | "failed";

const MIN_TICK = 0;

function clampTick(tick: number): number {
  if (!Number.isFinite(tick)) return MIN_TICK;
  return Math.max(MIN_TICK, Math.round(tick));
}

/** A completion is only valid for the epoch it was issued under. */
function isCurrent(a: number, b: number): boolean {
  return a === b;
}

export class StudioTransportMachine {
  private phase: TransportPhase = "stopped";
  private epoch = 0;
  private tick = 0;
  private recordIntent = false;
  private countInBeats = 0;
  private pendingPlayEpoch: number | null = null;

  constructor(initialTick = 0) {
    this.tick = clampTick(initialTick);
  }

  getState(): TransportState {
    return {
      phase: this.phase,
      epoch: this.epoch,
      tick: this.tick,
      recordIntent: this.recordIntent,
      countInBeats: this.countInBeats,
      pendingPlayEpoch: this.pendingPlayEpoch
    };
  }

  /** The render clock is running, including during count-in and recording. */
  isRunning(): boolean {
    return this.phase === "countIn" || this.phase === "playing" || this.phase === "recording";
  }

  /** A receipt or a preparation is outstanding for this transport. */
  isBusy(): boolean {
    return this.phase === "preparing" || this.phase === "stopping";
  }

  /**
   * Route one command. Play and Record both start a run, so they share the
   * preparation path; Record only adds the capture boundary and count-in.
   */
  request(command: TransportCommand, at: TransportRequest = {}): TransportDecision {
    if (command === "play") return this.requestStart(false, at);
    if (command === "record") return this.requestStart(true, at);
    if (command === "stop") return this.requestStop();
    if (command === "pause") return this.requestPause();
    if (command === "seek") return this.requestSeek(at);
    if (command === "toggle") {
      if (this.isRunning()) return this.requestPause();
      return this.requestStart(false, at);
    }
    return this.decide([], "illegal");
  }

  /**
   * Report that asynchronous work completed. `epoch` is the token the work was
   * issued with, so a completion for an outdated run is discarded.
   */
  settle(epoch: number, outcome: TransportOutcome): TransportDecision {
    if (!isCurrent(epoch, this.epoch)) return this.decide([], "stale");
    if (outcome === "failed") {
      // A failed preparation or finalization leaves the transport stopped,
      // with no capture boundary and no clock anchor.
      this.phase = "stopped";
      this.recordIntent = false;
      this.countInBeats = 0;
      this.pendingPlayEpoch = null;
      return this.decide([], null);
    }
    if (this.phase === "stopping") {
      const queued = this.pendingPlayEpoch;
      this.pendingPlayEpoch = null;
      if (queued !== null && isCurrent(queued, this.epoch)) {
        // The graph is free and the Play was not superseded: prepare it now.
        // The prepare owns a new epoch, so a late completion cannot alias.
        this.epoch++;
        this.phase = "preparing";
        this.recordIntent = false;
        this.countInBeats = 0;
        return this.decide(["unlock-audio", "prepare"], null);
      }
      this.phase = "stopped";
      return this.decide([], null);
    }
    if (this.phase !== "preparing") return this.decide([], "stale");
    if (this.countInBeats > 0) {
      this.phase = "countIn";
      return this.decide(["resume-context", "start-clock", "start-count-in"], null);
    }
    if (this.recordIntent) {
      this.phase = "recording";
      return this.decide(["resume-context", "start-clock", "start-capture"], null);
    }
    this.phase = "playing";
    return this.decide(["resume-context", "start-clock"], null);
  }

  /**
   * The render clock reached the end of the count-in. This is the only place
   * that opens capture for a count-in release, so a Stop during count-in can
   * never finalize a take that was never opened.
   */
  beginCapture(): TransportDecision {
    if (this.phase !== "countIn") return this.decide([], "illegal");
    this.phase = "recording";
    return this.decide(["start-capture"], null);
  }

  /** Frame-accurate position from the render clock. */
  advance(tick: number): TransportState {
    if (this.isRunning()) this.tick = clampTick(tick);
    return this.getState();
  }

  /**
   * Adopt a run owned by an external transport, where another engine is the
   * clock authority (the native session). The caller has already performed the
   * work, so this emits no action; the epoch still moves, so no queued Play or
   * earlier completion can act on the adopted run.
   */
  adopt(playing: boolean, recording: boolean, tick = this.tick): TransportState {
    this.epoch++;
    this.tick = clampTick(tick);
    this.recordIntent = playing && recording;
    this.countInBeats = 0;
    this.pendingPlayEpoch = null;
    this.phase = !playing ? "stopped" : recording ? "recording" : "playing";
    return this.getState();
  }

  /** A seek or a graph replacement moved the position while stopped. */
  setPosition(tick: number): TransportState {
    this.tick = clampTick(tick);
    return this.getState();
  }

  // ------------------------------------------------------------------ start ---

  private requestStart(record: boolean, at: TransportRequest): TransportDecision {
    const countInBeats = record ? Math.max(0, Math.round(at.countInBeats ?? 0)) : 0;
    const tick = typeof at.tick === "number" ? clampTick(at.tick) : this.tick;
    if (this.phase === "stopping") {
      if (record) return this.decide([], "in-flight");
      // Play while a Stop receipt is in flight: stay inside the gesture and
      // start only when the receipt settles under this same epoch.
      this.pendingPlayEpoch = this.epoch;
      return this.decide(["unlock-audio"], null);
    }
    if (record && this.phase === "playing") {
      // Punch-in: the clock, the graph and every backing score keep running.
      // Only the capture boundary opens, at the position that is heard.
      this.recordIntent = true;
      this.phase = "recording";
      return this.decide(["start-capture"], null);
    }
    if (this.isBusy() || this.isRunning()) return this.decide([], "in-flight");
    // This run owns a new epoch, so every completion issued for an earlier
    // attempt is discarded instead of restarting the clock.
    this.epoch++;
    this.tick = tick;
    this.recordIntent = record;
    this.countInBeats = countInBeats;
    this.phase = "preparing";
    return this.decide(["unlock-audio", "prepare"], null);
  }

  // ------------------------------------------------------------ stop/pause ---

  private requestStop(): TransportDecision {
    if (this.phase === "stopped" && this.tick === 0) return this.decide([], "illegal");
    // A newer Stop invalidates the receipt it replaces and any queued Play.
    this.epoch++;
    this.pendingPlayEpoch = null;
    if (this.phase === "stopped") {
      // Stopped at a seeked position: Stop still rewinds it.
      this.tick = 0;
      return this.decide(["rewind"], null);
    }
    if (this.phase === "stopping") {
      // The outgoing receipt keeps finalizing; do not start a second one.
      return this.decide([], null);
    }
    if (this.phase === "preparing") {
      this.phase = "stopped";
      this.recordIntent = false;
      this.countInBeats = 0;
      this.tick = 0;
      return this.decide(["rewind"], null);
    }
    const finalize = this.phase === "recording";
    const actions: TransportAction[] = ["cancel-future-events"];
    if (finalize) actions.push("finalize-take");
    actions.push("rewind");
    this.phase = finalize ? "stopping" : "stopped";
    this.recordIntent = false;
    this.countInBeats = 0;
    this.tick = 0;
    return this.decide(actions, null);
  }

  private requestPause(): TransportDecision {
    if (this.phase === "preparing") {
      // Pausing a start that never reached the clock cancels the preparation
      // and keeps the musical position; there is no take to finalize.
      this.epoch++;
      this.pendingPlayEpoch = null;
      this.phase = "stopped";
      this.recordIntent = false;
      this.countInBeats = 0;
      return this.decide(["hold-position"], null);
    }
    if (!this.isRunning()) return this.decide([], "illegal");
    this.epoch++;
    this.pendingPlayEpoch = null;
    // Count-in never opened capture, so pausing it must not finalize a take.
    const finalize = this.phase === "recording";
    const actions: TransportAction[] = ["cancel-future-events"];
    if (finalize) actions.push("finalize-take");
    actions.push("hold-position");
    this.phase = finalize ? "stopping" : "stopped";
    this.recordIntent = false;
    this.countInBeats = 0;
    return this.decide(actions, null);
  }

  // ------------------------------------------------------------------- seek ---

  private requestSeek(at: TransportRequest): TransportDecision {
    if (typeof at.seekTick !== "number") return this.decide([], "illegal");
    // A recording owns the capture boundary and a preparation owns the graph.
    if (this.isBusy() || this.phase === "recording") return this.decide([], "in-flight");
    this.tick = clampTick(at.seekTick);
    return this.decide(["seek"], null);
  }

  private decide(actions: TransportAction[], refusal: TransportRefusal | null): TransportDecision {
    return { state: this.getState(), actions, refusal };
  }
}
