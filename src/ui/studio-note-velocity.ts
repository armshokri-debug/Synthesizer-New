import type { StudioNoteSpan } from "../studio/types";

export const MIN_MIDI_VELOCITY = 1;
export const MAX_MIDI_VELOCITY = 127;
export const DEFAULT_MIDI_VELOCITY = 108; // ~0.85

export function clampMidiVelocity(midiVel: number): number {
  const n = Number.isFinite(midiVel) ? Math.round(midiVel) : DEFAULT_MIDI_VELOCITY;
  return Math.max(MIN_MIDI_VELOCITY, Math.min(MAX_MIDI_VELOCITY, n));
}

export function velocityToMidi(velocity: number): number {
  const v = Number.isFinite(velocity) ? velocity : DEFAULT_MIDI_VELOCITY / MAX_MIDI_VELOCITY;
  return clampMidiVelocity(v * MAX_MIDI_VELOCITY);
}

export function midiToVelocity(midiVel: number): number {
  return clampMidiVelocity(midiVel) / MAX_MIDI_VELOCITY;
}

/**
 * Apply a signed MIDI velocity delta to selected notes using each note's captured
 * original MIDI velocity, preserving exact relative differences even if a continuous
 * drag temporarily hits 1 or 127 and moves back. Never modifies pitch or timing.
 */
export function applyRelativeVelocityDelta(
  spans: readonly StudioNoteSpan[],
  selectedIndices: ReadonlySet<number>,
  origMidis: ReadonlyMap<number, number>,
  deltaMidi: number
): StudioNoteSpan[] {
  const delta = Number.isFinite(deltaMidi) ? Math.round(deltaMidi) : 0;
  return spans.map((span, idx) => {
    if (!selectedIndices.has(idx)) return { ...span };
    const baseMidi = origMidis.get(idx) ?? velocityToMidi(span.velocity);
    return {
      ...span,
      velocity: midiToVelocity(baseMidi + delta)
    };
  });
}

/**
 * Apply a numeric target velocity (1–127) to selected notes:
 * - Single note (or equal-velocity selection): sets exact target velocity.
 * - Multi-note selection with mixed velocities: shifts every selected note by
 *   `(targetMidi - meanSelectedMidi)`, preserving relative velocity differences.
 */
export function applyNumericVelocity(
  spans: readonly StudioNoteSpan[],
  selectedIndices: ReadonlySet<number>,
  targetMidi: number
): StudioNoteSpan[] {
  const clampedTarget = clampMidiVelocity(targetMidi);
  const origMidis = new Map<number, number>();
  let sum = 0;
  let minV = MAX_MIDI_VELOCITY;
  let maxV = MIN_MIDI_VELOCITY;
  selectedIndices.forEach((idx) => {
    const s = spans[idx];
    if (!s) return;
    const m = velocityToMidi(s.velocity);
    origMidis.set(idx, m);
    sum += m;
    if (m < minV) minV = m;
    if (m > maxV) maxV = m;
  });
  if (origMidis.size === 0) return spans.map((s) => ({ ...s }));
  if (origMidis.size === 1 || minV === maxV) {
    return spans.map((span, idx) =>
      origMidis.has(idx) ? { ...span, velocity: midiToVelocity(clampedTarget) } : { ...span }
    );
  }
  const anchor = Math.round(sum / origMidis.size);
  const delta = clampedTarget - anchor;
  return applyRelativeVelocityDelta(spans, selectedIndices, origMidis, delta);
}

/**
 * Set a velocity ramp across the selection in time order (first note → last).
 * One selected note receives the start velocity; pitch and timing are untouched.
 */
export function applyVelocityRamp(
  spans: readonly StudioNoteSpan[],
  selectedIndices: ReadonlySet<number>,
  startMidi: number,
  endMidi: number
): StudioNoteSpan[] {
  const order = [...selectedIndices]
    .filter((idx) => spans[idx])
    .sort((a, b) => spans[a].startTick - spans[b].startTick || spans[a].midi - spans[b].midi);
  if (order.length === 0) return spans.map((span) => ({ ...span }));
  const from = clampMidiVelocity(startMidi);
  const to = clampMidiVelocity(endMidi);
  const byIndex = new Map<number, number>();
  order.forEach((idx, position) => {
    const value = order.length === 1
      ? from
      : from + ((to - from) * position) / (order.length - 1);
    byIndex.set(idx, Math.round(value));
  });
  return spans.map((span, idx) => {
    const midiVelocity = byIndex.get(idx);
    return midiVelocity === undefined ? { ...span } : { ...span, velocity: midiToVelocity(midiVelocity) };
  });
}
