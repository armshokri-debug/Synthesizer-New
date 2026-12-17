/**
 * MOWJ Studio — Automation data model.
 *
 * Pure, deterministic control-domain logic. No DOM, no audio, no transport.
 * Points store natural parameter values (the parameter's own range); lanes
 * are per track + parameter. Everything is designed for one hundred tracks:
 * points are sorted, evaluated by binary search, capped per lane, and edits
 * are copy-on-write so concurrent readers never see a half-applied state.
 *
 * Rendering-side consumers only read; the editor in ./lane-editor owns writes.
 */
import { STUDIO_PPQ, STUDIO_TICKS_PER_BAR } from "../types";

/** How automation is interpolated from one point towards the next. */
export type AutomationCurve = "linear" | "stepped";

export interface AutomationPoint {
  /** Arrangement tick (PPQ). Integer, unique within a lane. */
  tick: number;
  /** Natural parameter value, clamped to the parameter's range. */
  value: number;
  /** Interpolation from this point to the next (default: linear). */
  curve: AutomationCurve;
}

/** A named automatable parameter with its natural range. */
export interface AutomationParamDef {
  /** Stable id used in projects ("volume", "pan", "instrument:cutoff", "fx:reverbOut"). */
  id: string;
  label: string;
  group: "mixer" | "instrument" | "fx";
  min: number;
  max: number;
  /** Value used when the lane has no points. */
  defaultValue: number;
  unit?: string;
}

export interface AutomationLane {
  trackId: string;
  paramId: string;
  points: readonly AutomationPoint[];
}

export const MAX_POINTS_PER_LANE = 4096;

/** The mixer domain every Studio track shares, always available for automation. */
export function mixerParamDefs(): AutomationParamDef[] {
  return [
    { id: "volume", label: "Volume", group: "mixer", min: 0, max: 1, defaultValue: 1, unit: "lin" },
    { id: "pan", label: "Pan", group: "mixer", min: -1, max: 1, defaultValue: 0, unit: "L/R" }
  ];
}

/** Build a def for an instrument or FX parameter whose range the caller knows. */
export function customParamDef(
  id: string,
  label: string,
  group: "instrument" | "fx",
  min: number,
  max: number,
  defaultValue: number,
  unit?: string
): AutomationParamDef {
  return { id, label, group, min, max, defaultValue, unit };
}

export function paramKey(trackId: string, paramId: string): string {
  return `${trackId}\u0000${paramId}`;
}

export function splitParamKey(key: string): { trackId: string; paramId: string } | null {
  const sep = key.indexOf("\u0000");
  if (sep <= 0 || sep === key.length - 1) return null;
  return { trackId: key.slice(0, sep), paramId: key.slice(sep + 1) };
}

export function clampValue(def: AutomationParamDef, value: number): number {
  if (!Number.isFinite(value)) return def.defaultValue;
  return Math.min(def.max, Math.max(def.min, value));
}

export function clampTick(tick: number, totalTicks: number): number {
  if (!Number.isFinite(tick)) return 0;
  const rounded = Math.round(tick);
  return Math.max(0, Math.min(totalTicks, rounded));
}

/** Keep a point list sorted and unique by tick, clamped to the parameter and cap. */
export function normalizePoints(
  def: AutomationParamDef,
  points: readonly AutomationPoint[],
  totalTicks: number
): AutomationPoint[] {
  const sorted = [...points]
    .filter(point => Number.isFinite(point.tick) && Number.isFinite(point.value))
    .sort((a, b) => a.tick - b.tick);
  const out: AutomationPoint[] = [];
  for (const point of sorted) {
    const tick = clampTick(point.tick, totalTicks);
    const previous = out[out.length - 1];
    if (previous && previous.tick === tick) {
      // Same-tick duplicates collapse deterministically: the last write wins.
      out[out.length - 1] = { ...point, tick, value: clampValue(def, point.value), curve: point.curve === "stepped" ? "stepped" : "linear" };
      continue;
    }
    if (out.length >= MAX_POINTS_PER_LANE) break;
    out.push({ tick, value: clampValue(def, point.value), curve: point.curve === "stepped" ? "stepped" : "linear" });
  }
  return out;
}

/**
 * Deterministic evaluation at an arbitrary arrangement position.
 * - Empty lane → the parameter default.
 * - Before the first point → the first point's value (continuous audio).
 * - After the last point → the last point's value.
 * - "stepped" holds the point's value until the next point; "linear" ramps.
 * The returned object is reused per call site free of allocations beyond two
 * numbers; no arrays are created.
 */
export function evaluateLane(
  points: readonly AutomationPoint[],
  def: AutomationParamDef,
  tick: number
): { value: number; curve: AutomationCurve } {
  if (!points.length) return { value: def.defaultValue, curve: "linear" };
  if (!Number.isFinite(tick)) return { value: points[0].value, curve: points[0].curve };
  let low = 0;
  let high = points.length - 1;
  if (tick < points[low].tick) return { value: points[low].value, curve: points[low].curve };
  if (tick >= points[high].tick) return { value: points[high].value, curve: points[high].curve };
  // Binary search for the last point with tick <= requested tick.
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (points[mid].tick <= tick) low = mid; else high = mid;
  }
  const left = points[low];
  if (left.curve === "stepped") return { value: left.value, curve: "stepped" };
  const right = points[high];
  const span = right.tick - left.tick;
  if (span <= 0) return { value: right.value, curve: left.curve };
  const t = (tick - left.tick) / span;
  return { value: left.value + (right.value - left.value) * t, curve: "linear" };
}

/** Value of a lane at a position inside a looped span (tick is caller-wrapped). */
export function wrapLoopTick(tick: number, loopStart: number, loopEnd: number): number {
  if (!Number.isFinite(tick)) return 0;
  if (!Number.isFinite(loopStart) || !Number.isFinite(loopEnd) || !(loopEnd > loopStart)) return tick;
  const span = loopEnd - loopStart;
  if (tick < loopStart) return loopStart;
  const wrapped = loopStart + ((tick - loopStart) % span);
  return wrapped >= loopEnd ? loopStart : wrapped;
}

/** Deterministic snapped tick used by editing and recording. */
export function snapAutoTick(tick: number, grid: number): number {
  if (!Number.isFinite(tick)) return 0;
  const snapped = Number.isFinite(grid) && grid > 0 ? Math.round(tick / grid) * grid : Math.round(tick);
  return snapped === 0 ? 0 : snapped;
}

export function autoSnapGridBar(): number {
  return STUDIO_TICKS_PER_BAR;
}

export function autoSnapGridBeat(): number {
  return STUDIO_PPQ;
}
