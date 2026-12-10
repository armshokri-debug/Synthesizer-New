/**
 * MOWJ Studio — automation recording state machine (Read / Touch / Latch).
 *
 * Independent control-domain logic: the integration supplies transport ticks
 * and control values, the recorder decides which parameter owns writing, when
 * points are created, and how the write ends. Deterministic, allocation-bounded
 * and testable without any audio or DOM.
 *
 * Ownership is **track-scoped**: two tracks automating "volume" never contend.
 * Scope key = trackId + paramId (the same identity the lane store uses).
 *
 * Ownership rules (deterministic):
 * - One parameter on one track is "held" at a time: the last one touched.
 * - Touching another scope releases the held scope first — its accumulated
 *   points move to the completed queue, so pending writes commit safely on
 *   ownership changes, mode changes and transport stops alike.
 * - Touch mode: the write window is exactly the gesture; on release the span
 *   is queued with `readAgain=true` so the integrator resumes reading the lane.
 * - Latch mode: the release value keeps writing on every transport tick until
 *   transport stops or the mode changes — then the span is queued.
 * - Read mode writes nothing.
 * - `drainCompleted()` is the single commit hand-off: the integrator calls it
 *   after any stop, mode change or ownership change and commits each span with
 *   `AutomationEditor.mergePoints`, which preserves automation outside the
 *   recorded span.
 *
 * Loop boundaries: with a loop window set, incoming transport ticks may wrap.
 * The recorder tracks cycle offsets so recorded ticks stay monotonically
 * increasing across passes; playback evaluation wraps with `wrapLoopTick`, so
 * a pass-N write lands on the same musical position.
 */
import { clampValue, type AutomationParamDef } from "./model";

export type AutomationRecordMode = "read" | "touch" | "latch";

export interface RecordedSpan {
  trackId: string;
  paramId: string;
  /** Points with absolute arrangement ticks, sorted, monotonically increasing. */
  points: { tick: number; value: number; curve: "linear" | "stepped" }[];
  /** True when the integrator must resume reading the lane after release. */
  readAgain: boolean;
  /** Latch carry value, or null when not latching. */
  latchValue: number | null;
}

export interface RecorderOptions {
  /** Minimum tick distance between recorded points (default one 1/32 grid). */
  minTickSpacing?: number;
  /** Minimum relative value change to record a new point (default 1/200 of range). */
  valueEpsilon?: number;
  /** Maximum buffered points per gesture (hard bound, both modes). */
  maxPoints?: number;
}

const DEFAULT_MAX_POINTS = 512;

interface HeldSpan {
  trackId: string;
  paramId: string;
  def: AutomationParamDef;
  points: { tick: number; value: number; curve: "linear" | "stepped" }[];
  latched: boolean;
  lastRawTick: number;
  lastTick: number;
  lastValue: number;
  cycleOffset: number;
}

export class AutomationRecorder {
  private mode: AutomationRecordMode = "read";
  private loop: { start: number; end: number } | null = null;
  private held: HeldSpan | null = null;
  private completed: RecordedSpan[] = [];
  private options: Required<RecorderOptions>;

  constructor(options: RecorderOptions = {}) {
    this.options = {
      minTickSpacing: options.minTickSpacing ?? 60,
      valueEpsilon: options.valueEpsilon ?? 0.005,
      maxPoints: options.maxPoints ?? DEFAULT_MAX_POINTS
    };
  }

  modeNow(): AutomationRecordMode {
    return this.mode;
  }

  heldScope(): { trackId: string; paramId: string } | null {
    return this.held ? { trackId: this.held.trackId, paramId: this.held.paramId } : null;
  }

  setMode(mode: AutomationRecordMode): void {
    if (mode === this.mode) return;
    this.flushHeld();
    this.mode = mode;
  }

  /** Declare the loop window so wrapped transport ticks record monotonically. */
  setLoopWindow(start: number, end: number): void {
    this.loop = end > start ? { start, end } : null;
  }

  clearLoopWindow(): void {
    this.loop = null;
  }

  /** True when a touched control must actually write (deterministic gate). */
  writes(trackId: string, paramId: string): boolean {
    if (this.mode === "read" || !this.held) return false;
    if (this.held.trackId !== trackId || this.held.paramId !== paramId) return false;
    return this.mode === "touch" || this.held.latched;
  }

  /**
   * Begin touching a control. A held different scope is released first and its
   * pending points queued (safe commit on ownership change).
   */
  beginTouch(trackId: string, paramId: string, def: AutomationParamDef, tick: number, value: number): RecordedSpan {
    if (this.held && (this.held.trackId !== trackId || this.held.paramId !== paramId)) this.flushHeld();
    this.held = {
      trackId,
      paramId,
      def,
      points: [],
      latched: false,
      lastRawTick: Number.isFinite(tick) ? Math.round(tick) : 0,
      lastTick: Number.isFinite(tick) ? Math.round(tick) : 0,
      lastValue: Number.NaN,
      cycleOffset: 0
    };
    return this.moveTouch(trackId, paramId, tick, value);
  }

  /** Continue the gesture; records sparsely to bound the buffer. */
  moveTouch(trackId: string, paramId: string, tick: number, value: number): RecordedSpan {
    if (!this.held || this.held.trackId !== trackId || this.held.paramId !== paramId || this.mode === "read") {
      return this.spanFor(trackId, paramId);
    }
    const held = this.held;
    const clamped = clampValue(held.def, value);
    const raw = Number.isFinite(tick) ? Math.round(tick) : held.lastRawTick;
    // Loop wrap: a backwards jump inside a declared loop window starts a new
    // pass. The baseline resets so only one increment happens per wrap.
    if (this.loop && raw < held.lastRawTick) held.cycleOffset += this.loop.end - this.loop.start;
    held.lastRawTick = raw;
    const at = Math.max(held.lastTick, raw + held.cycleOffset);
    const previous = held.points[held.points.length - 1];
    const movedTick = !previous || at - previous.tick >= this.options.minTickSpacing;
    const movedValue = Number.isNaN(held.lastValue) || Math.abs(clamped - held.lastValue) >= this.options.valueEpsilon;
    if (!previous || movedTick || movedValue) {
      // Browser input and pointer release can share a musical tick. The
      // last accepted value owns that tick; do not generate invalid duplicates.
      if(previous&&previous.tick===at)previous.value=clamped;
      else held.points.push({ tick: at, value: clamped, curve: "linear" });
      held.lastTick = Math.max(held.lastTick, at);
      held.lastValue = clamped;
      this.thin(held);
    }
    return this.spanFor(trackId, paramId);
  }

  /**
   * End the gesture. Touch mode: the span is queued with readAgain. Latch
   * mode: writing continues (latchTick) until release/stop/mode change.
   */
  endTouch(trackId: string, paramId: string, tick: number, value: number): RecordedSpan {
    if (!this.held || this.held.trackId !== trackId || this.held.paramId !== paramId) {
      return this.spanFor(trackId, paramId);
    }
    const final = this.moveTouch(trackId, paramId, tick, value);
    if (this.mode === "latch") {
      const held = this.held;
      held.latched = true;
      held.lastValue = final.points.length ? final.points[final.points.length - 1].value : clampValue(held.def, value);
      return { ...final, latchValue: held.lastValue, readAgain: false };
    }
    const span: RecordedSpan = { ...final, readAgain: true, latchValue: null };
    if (span.points.length) this.completed.push(span);
    this.held = null;
    return span;
  }

  /** Latch carry: write the held value at the next transport tick. */
  latchTick(trackId: string, paramId: string, tick: number): RecordedSpan {
    if (this.mode !== "latch" || !this.held || !this.held.latched ||
        this.held.trackId !== trackId || this.held.paramId !== paramId) {
      return this.spanFor(trackId, paramId);
    }
    const held = this.held;
    const raw = Number.isFinite(tick) ? Math.round(tick) : held.lastRawTick;
    if (this.loop && raw < held.lastRawTick) held.cycleOffset += this.loop.end - this.loop.start;
    held.lastRawTick = raw;
    const at = Math.max(held.lastTick, raw + held.cycleOffset);
    const last = held.points[held.points.length - 1];
    if (!last || at > last.tick) {
      held.points.push({ tick: at, value: held.lastValue, curve: "linear" });
      held.lastTick = at;
      this.thin(held);
    }
    return this.spanFor(trackId, paramId);
  }

  /** Transport stopped or mode left: flush pending writes to the queue. */
  release(): void {
    this.flushHeld();
  }

  /** Commit hand-off: every finished gesture span since the last drain. */
  drainCompleted(): RecordedSpan[] {
    const spans = this.completed;
    this.completed = [];
    return spans;
  }

  pendingCount(): number {
    return this.completed.length + (this.held && this.held.points.length ? 1 : 0);
  }

  private flushHeld(): void {
    if (!this.held) return;
    const held = this.held;
    this.completed.push({
      trackId: held.trackId,
      paramId: held.paramId,
      points: held.points.map(point => ({ ...point })),
      readAgain: true,
      latchValue: null
    });
    this.held = null;
  }

  private thin(held: HeldSpan): void {
    if (held.points.length <= this.options.maxPoints) return;
    const thinned = held.points.filter((_, index) => index % 2 === 0 || index === held.points.length - 1);
    held.points = thinned;
  }

  private spanFor(trackId: string, paramId: string): RecordedSpan {
    if (!this.held || this.held.trackId !== trackId || this.held.paramId !== paramId) {
      return { trackId, paramId, points: [], readAgain: false, latchValue: null };
    }
    return {
      trackId,
      paramId,
      points: this.held.points.map(point => ({ ...point })),
      readAgain: false,
      latchValue: this.held.latched ? this.held.lastValue : null
    };
  }
}

/** Deterministic conflict policy helper: which scope owns the next write. */
export function resolveOwnership(
  mode: AutomationRecordMode,
  held: { trackId: string; paramId: string } | null,
  requested: { trackId: string; paramId: string }
): { owner: { trackId: string; paramId: string } | null; supersede: { trackId: string; paramId: string } | null } {
  if (mode === "read") return { owner: null, supersede: null };
  if (!held || (held.trackId === requested.trackId && held.paramId === requested.paramId)) {
    return { owner: requested, supersede: null };
  }
  return { owner: requested, supersede: held };
}
