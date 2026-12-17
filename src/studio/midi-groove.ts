import type { StudioNoteSpan } from "./types";

export interface GrooveResult {
  spans: StudioNoteSpan[];
  changed: number;
}

function chosen(spans: readonly StudioNoteSpan[], selected: ReadonlySet<number> | null): number[] {
  if (!selected || selected.size === 0) return spans.map((_, idx) => idx);
  return [...selected].filter((idx) => spans[idx]).sort((a, b) => a - b);
}

function clampNote(start: number, end: number, limit: number): { startTick: number; endTick: number } | null {
  const duration = Math.max(1, end - start);
  if (duration > limit) return null;
  let nextStart = Math.max(0, Math.round(start));
  let nextEnd = nextStart + duration;
  if (nextEnd > limit) {
    nextEnd = limit;
    nextStart = Math.max(0, limit - duration);
  }
  if (nextEnd <= nextStart) return null;
  return { startTick: nextStart, endTick: nextEnd };
}

/** Partial quantization: 100 percent fully snapped, 0 percent untouched. */
export function quantizeNoteSpans(
  spans: readonly StudioNoteSpan[],
  selected: ReadonlySet<number> | null,
  gridTicks: number,
  strengthPercent: number,
  limit: number
): GrooveResult {
  const grid = Math.max(1, Math.round(gridTicks));
  const strength = Math.max(0, Math.min(100, strengthPercent)) / 100;
  if (strength === 0) return { spans: spans.map((span) => ({ ...span })), changed: 0 };
  const targets = new Set(chosen(spans, selected));
  if (targets.size === 0) return { spans: spans.map((span) => ({ ...span })), changed: 0 };
  const maxStart = Math.max(0, Math.floor((limit - 1) / grid) * grid);
  let changed = 0;
  const next = spans.map((span, idx) => {
    if (!targets.has(idx)) return { ...span };
    const snapped = Math.max(0, Math.min(maxStart, Math.round(span.startTick / grid) * grid));
    const start = Math.round(span.startTick + (snapped - span.startTick) * strength);
    const bounded = clampNote(start, start + (span.endTick - span.startTick), limit);
    if (!bounded) return { ...span };
    if (bounded.startTick !== span.startTick || bounded.endTick !== span.endTick) changed++;
    return { ...span, startTick: bounded.startTick, endTick: bounded.endTick };
  });
  return { spans: next, changed };
}

/** Delay every odd grid subdivision by up to half a step; durations are kept. */
export function swingNoteSpans(
  spans: readonly StudioNoteSpan[],
  selected: ReadonlySet<number> | null,
  gridTicks: number,
  percent: number,
  limit: number
): GrooveResult {
  const grid = Math.max(1, Math.round(gridTicks));
  const amount = (Math.max(0, Math.min(100, percent)) / 100) * grid * 0.5;
  if (amount <= 0) return { spans: spans.map((span) => ({ ...span })), changed: 0 };
  const targets = new Set(chosen(spans, selected));
  let changed = 0;
  const next = spans.map((span, idx) => {
    if (!targets.has(idx)) return { ...span };
    const subdivision = Math.floor(span.startTick / grid);
    if (subdivision % 2 === 0) return { ...span };
    const bounded = clampNote(span.startTick + amount, span.endTick + amount, limit);
    if (!bounded) return { ...span };
    if (bounded.startTick !== span.startTick || bounded.endTick !== span.endTick) changed++;
    return { ...span, startTick: bounded.startTick, endTick: bounded.endTick };
  });
  return { spans: next, changed };
}

function prng(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value ^= value << 13;
    value >>>= 0;
    value ^= value >>> 17;
    value ^= value << 5;
    value >>>= 0;
    return value / 0x100000000;
  };
}

function symmetric(random: () => number, range: number): number {
  if (range <= 0) return 0;
  return Math.round((random() * 2 - 1) * range);
}

/**
 * Deterministic humanization: the same spans, selection and seed always
 * produce the same result, so Undo/Redo and tests never depend on randomness.
 */
export function humanizeNoteSpans(
  spans: readonly StudioNoteSpan[],
  selected: ReadonlySet<number> | null,
  timingTicks: number,
  velocityMidi: number,
  seed: number,
  limit: number
): GrooveResult {
  const targets = new Set(chosen(spans, selected));
  if (targets.size === 0) return { spans: spans.map((span) => ({ ...span })), changed: 0 };
  let changed = 0;
  const next = spans.map((span, idx) => {
    if (!targets.has(idx)) return { ...span };
    const random = prng((seed ^ Math.imul(idx + 1, 0x9e3779b1) ^ Math.imul(span.midi + 1, 0x85ebca6b)) >>> 0);
    const timing = symmetric(random, Math.max(0, Math.abs(timingTicks)));
    const velocity = symmetric(random, Math.max(0, Math.abs(velocityMidi)));
    const bounded = clampNote(span.startTick + timing, span.endTick + timing, limit);
    if (!bounded) return { ...span };
    // A timing-only edit must preserve the exact stored velocity, not round it to MIDI steps.
    const nextVelocity = velocity === 0 ? span.velocity : Math.max(1, Math.min(127, Math.round(span.velocity * 127) + velocity)) / 127;
    if (bounded.startTick !== span.startTick || bounded.endTick !== span.endTick ||
        Math.abs(nextVelocity - span.velocity) > 1e-9) changed++;
    return { ...span, startTick: bounded.startTick, endTick: bounded.endTick, velocity: nextVelocity };
  });
  return { spans: next, changed };
}
