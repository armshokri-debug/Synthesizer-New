/**
 * MOWJ Studio — renderer-owned automation scheduling for mixer volume/pan.
 *
 * The audio renderer owns the ramps: automation points are written onto the
 * track's own AudioParam timeline (fader gain / stereo panner), so the audio
 * thread interpolates them sample-aligned. The main thread only plans and
 * submits one bounded window of events per scheduler step — no per-sample or
 * per-block timing, no allocations in the steady state, and the persisted
 * automation map is never mutated during playback (read-only).
 *
 * Pure planning is separated from application so the window maths is
 * deterministically testable against any AudioParam-like sink.
 */
import { evaluateLane, type AutomationParamDef, type AutomationPoint } from "./model";

export interface ScheduleWindow {
  /** First tick of the window (exclusive; the hold value is evaluated here). */
  startTick: number;
  /** Last tick of the window (inclusive; fractional ticks allowed). */
  endTick: number;
  /** Context time of startTick (seconds on the AudioParam timeline). */
  startAudio: number;
  /** Seconds per tick at the anchor tempo. */
  secPerTick: number;
}

export type ScheduledAutomationOp =
  | { kind: "set"; time: number; value: number }
  | { kind: "ramp"; time: number; value: number };

/**
 * Plan the AudioParam operations for one window of a lane.
 *
 * Semantics (matching evaluateLane exactly):
 * - The window opens holding the lane's value just before startTick.
 * - For each point P in (startTick, endTick], the transition from the previous
 *   point A is applied at P's time: A linear → ramp to P; A stepped → set P.
 * - The first point of the lane applies as a set.
 * - A trailing hold is emitted at the evaluated lane value at the window end,
 *   so a linear segment that continues past the window keeps ramping across
 *   the seam exactly (partial windows never clamp to the last point), and a
 *   stepped hold persists unchanged.
 */
export function planAutomationWindow(
  points: readonly AutomationPoint[],
  def: AutomationParamDef,
  window: ScheduleWindow
): ScheduledAutomationOp[] {
  const ops: ScheduledAutomationOp[] = [];
  if (!points.length || !(window.endTick > window.startTick) || !(window.secPerTick > 0)) return ops;
  const timeOf = (tick: number) => window.startAudio + (tick - window.startTick) * window.secPerTick;
  let previous: AutomationPoint | null = null;
  let following: AutomationPoint | null = null;
  for (const point of points) {
    if (point.tick <= window.startTick) { previous = point; continue; }
    if (point.tick > window.endTick) { following=point; break; }
    const time = timeOf(point.tick);
    if (!previous) {
      ops.push({ kind: "set", time, value: point.value });
    } else if (previous.curve === "stepped") {
      ops.push({ kind: "set", time, value: point.value });
    } else {
      // Linear transition: the ramp starts implicitly from the previous
      // scheduled event — the opening anchor (mid-segment continuation) for
      // the first point, or the previous point's own ramp target after it.
      ops.push({ kind: "ramp", time, value: point.value });
    }
    previous = point;
  }
  if (previous) {
    // Hold to the end of the window at the lane's evaluated value there: a
    // linear segment whose successor lies beyond the window must keep its
    // mid-ramp value across the seam, while a stepped hold is unchanged.
    const endTime = timeOf(window.endTick);
    const last = ops[ops.length - 1];
    if (!last || last.time < endTime - 1e-9) {
      const holdValue = evaluateLane(points, def, window.endTick).value;
      ops.push({ kind: previous.curve==="linear" && following ? "ramp" : "set", time: endTime, value: holdValue });
    }
  }
  return ops;
}

/** The lane value the window opens with (used for the opening anchor). */
export function automationWindowAnchor(
  points: readonly AutomationPoint[],
  def: AutomationParamDef,
  window: ScheduleWindow
): number {
  return evaluateLane(points, def, window.startTick).value;
}

export interface AutomationParamLike {
  setValueAtTime(value: number, time: number): unknown;
  linearRampToValueAtTime(value: number, time: number): unknown;
  cancelScheduledValues(time: number): unknown;
}

/**
 * Apply a planned window: cancel anything later than the window start, hold
 * the opening value, then submit the planned operations in time order.
 * Bounded, idempotent per window and allocation-free beyond the op list.
 */
const scheduledEnd=new WeakMap<AutomationParamLike,number>();
export function applyAutomationWindow(
  param: AutomationParamLike,
  points: readonly AutomationPoint[],
  def: AutomationParamDef,
  window: ScheduleWindow
): void {
  if(Math.abs((scheduledEnd.get(param)??-Infinity)-window.startAudio)>1e-8)param.cancelScheduledValues(window.startAudio);
  param.setValueAtTime(automationWindowAnchor(points, def, window), window.startAudio);
  for (const op of planAutomationWindow(points, def, window)) {
    if (op.kind === "set") param.setValueAtTime(op.value, op.time);
    else param.linearRampToValueAtTime(op.value, op.time);
  }
  scheduledEnd.set(param,window.startAudio+(window.endTick-window.startTick)*window.secPerTick);
}

/** Re-assert the static control value (stop/seek/manual override hand-back). */
export function cancelAutomationWindow(param: AutomationParamLike, staticValue: number, now: number): void {
  scheduledEnd.delete(param);
  param.cancelScheduledValues(now);
  param.setValueAtTime(staticValue, now);
}
