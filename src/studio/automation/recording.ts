/**
 * MOWJ Studio — automation recording state machine (Read / Touch / Latch).
 *
 * Independent control-domain logic: the integration supplies transport ticks
 * and control values, the recorder decides which parameter owns writing, when
 * points are created, and how the write ends. Deterministic, allocation-bounded
 * and testable without any audio or DOM.
 *
 * Parameter ownership rules (deterministic):
 * - One parameter is "held" at a time: the last one the user touched.
 * - Touching another parameter while holding releases the held one first
 *   (its release bookkeeping completes), then the new parameter takes over.
 * - In Touch mode the write window is exactly [touchStart, touchEnd]; on
 *   release the recorder reports `readAgain=true` so the integrator returns
 *   the lane's played value (Read continues underneath).
 * - In Latch mode the release value keeps writing at every subsequent tick
 *   until transport stops or the mode changes.
 * - In Read mode nothing is written; gestures only feed the integrator.
 */
import { clampValue, snapAutoTick, type AutomationParamDef } from "./model";

export type AutomationRecordMode = "read" | "touch" | "latch";

export interface RecordedSpan {
  paramId: string;
  /** Points sorted by tick, with relative-to-nothing absolute arrangement ticks. */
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
  /** Maximum points buffered before the oldest are merged (hard bound). */
  maxPoints?: number;
}

const DEFAULT_MAX_POINTS = 512;

export class AutomationRecorder {
  private mode: AutomationRecordMode = "read";
  private held: {
    paramId: string;
    def: AutomationParamDef;
    points: { tick: number; value: number; curve: "linear" | "stepped" }[];
    latched: boolean;
    lastTick: number;
    lastValue: number;
  } | null = null;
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

  heldParamId(): string | null {
    return this.held?.paramId ?? null;
  }

  setMode(mode: AutomationRecordMode): void {
    if (mode === this.mode) return;
    this.release();
    this.mode = mode;
  }

  /** True when a touched control must actually write (deterministic gate). */
  writes(paramId: string): boolean {
    if (this.mode === "read") return false;
    if (this.held && this.held.paramId === paramId) return true;
    if (this.mode === "latch" && this.held?.latched) return this.held.paramId === paramId;
    return false;
  }

  /**
   * Begin touching a control. Returns the span so far (usually empty).
   * In Read mode this records nothing but still takes ownership so a later
   * mode switch behaves identically.
   */
  beginTouch(paramId: string, def: AutomationParamDef, tick: number, value: number): RecordedSpan {
    if (this.held && this.held.paramId !== paramId) this.release();
    const snapped = Math.max(0, Math.round(tick));
    this.held = {
      paramId,
      def,
      points: [],
      latched: false,
      lastTick: Number.isFinite(snapped) ? snapped : 0,
      lastValue: Number.NaN
    };
    return this.moveTouch(paramId, tick, value);
  }

  /**
   * Continue the gesture. Records a point only when the snapped tick moved or
   * the value moved beyond epsilon (thinning keeps memory bounded).
   */
  moveTouch(paramId: string, tick: number, value: number): RecordedSpan {
    if (!this.held || this.held.paramId !== paramId || this.mode === "read") {
      return this.spanFor(paramId);
    }
    const held = this.held;
    const at = Math.max(held.lastTick, Math.round(tick));
    const clamped = clampValue(held.def, value);
    const movedTick = held.points.length === 0 || at - held.points[held.points.length - 1].tick >= this.options.minTickSpacing;
    const movedValue = Number.isNaN(held.lastValue) || Math.abs(clamped - held.lastValue) >= this.options.valueEpsilon;
    if (held.points.length === 0 || movedTick || movedValue) {
      held.points.push({ tick: at, value: clamped, curve: "linear" });
      held.lastTick = at;
      held.lastValue = clamped;
      if (held.points.length > this.options.maxPoints) {
        // Drop every second point except the first and last (hard memory bound).
        const thinned = held.points.filter((_, index) => index % 2 === 0 || index === held.points.length - 1);
        held.points = thinned;
      }
    }
    return this.spanFor(paramId);
  }

  /**
   * End the gesture. Touch mode: stop writing (readAgain). Latch mode: keep
   * carrying the release value (latchValue set; readAgain false).
   */
  endTouch(paramId: string, tick: number, value: number): RecordedSpan {
    if (!this.held || this.held.paramId !== paramId) return this.spanFor(paramId);
    const held = this.held;
    const final = this.moveTouch(paramId, tick, value);
    if (this.mode === "latch") {
      held.latched = true;
      held.lastValue = final.points.length ? final.points[final.points.length - 1].value : clampValue(held.def, value);
      return { ...final, latchValue: held.lastValue, readAgain: false };
    }
    this.held = null;
    return { ...final, readAgain: true, latchValue: null };
  }

  /** Transport stopped or mode left: finish everything. */
  release(): void {
    this.held = null;
  }

  /** Latch carry: write the held value at the next transport tick. */
  latchTick(paramId: string, tick: number): RecordedSpan {
    if (this.mode !== "latch" || !this.held || !this.held.latched || this.held.paramId !== paramId) {
      return this.spanFor(paramId);
    }
    const held = this.held;
    const at = Math.max(held.lastTick, Math.round(tick));
    const last = held.points[held.points.length - 1];
    if (!last || at > last.tick) {
      held.points.push({ tick: at, value: held.lastValue, curve: "linear" });
      held.lastTick = at;
    }
    return { paramId, points: held.points.map(point => ({ ...point })), readAgain: false, latchValue: held.lastValue };
  }

  private spanFor(paramId: string): RecordedSpan {
    if (!this.held || this.held.paramId !== paramId) {
      return { paramId, points: [], readAgain: false, latchValue: null };
    }
    return {
      paramId,
      points: this.held.points.map(point => ({ ...point })),
      readAgain: false,
      latchValue: this.held.latched ? this.held.lastValue : null
    };
  }
}

/** Deterministic conflict policy helper: which parameter owns the next write. */
export function resolveOwnership(
  mode: AutomationRecordMode,
  heldParamId: string | null,
  requestedParamId: string
): { owner: string | null; supersede: string | null } {
  if (mode === "read") return { owner: null, supersede: null };
  if (!heldParamId || heldParamId === requestedParamId) return { owner: requestedParamId, supersede: null };
  return { owner: requestedParamId, supersede: heldParamId };
}
