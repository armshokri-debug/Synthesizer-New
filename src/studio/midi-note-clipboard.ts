import type { StudioNoteSpan } from "./types";

/** Notes copied from the piano roll, stored relative to their earliest start. */
export interface NoteClipboard {
  spans: StudioNoteSpan[];
}

function snap(tick: number, grid: number): number {
  return grid > 0 ? Math.round(tick / grid) * grid : Math.round(tick);
}

export function noteSelectionBounds(
  spans: readonly StudioNoteSpan[],
  selected: ReadonlySet<number>
): { startTick: number; endTick: number; lowestMidi: number; highestMidi: number } | null {
  let startTick = Infinity;
  let endTick = -Infinity;
  let lowestMidi = 128;
  let highestMidi = -1;
  selected.forEach((idx) => {
    const span = spans[idx];
    if (!span) return;
    startTick = Math.min(startTick, span.startTick);
    endTick = Math.max(endTick, span.endTick);
    lowestMidi = Math.min(lowestMidi, span.midi);
    highestMidi = Math.max(highestMidi, span.midi);
  });
  return Number.isFinite(startTick) ? { startTick, endTick, lowestMidi, highestMidi } : null;
}

/** Copy every selected note with its relative pitch, timing and velocity. */
export function noteSelectionCopy(
  spans: readonly StudioNoteSpan[],
  selected: ReadonlySet<number>
): NoteClipboard | null {
  const bounds = noteSelectionBounds(spans, selected);
  if (!bounds) return null;
  const indices = [...selected].filter((idx) => spans[idx]).sort((a, b) => a - b);
  return {
    spans: indices.map((idx) => {
      const span = spans[idx];
      return {
        ...span,
        startTick: span.startTick - bounds.startTick,
        endTick: span.endTick - bounds.startTick
      };
    })
  };
}

/** Cut in one atomic change: the caller commits `remaining` once. */
export function noteSelectionCut(
  spans: readonly StudioNoteSpan[],
  selected: ReadonlySet<number>
): { remaining: StudioNoteSpan[]; clipboard: NoteClipboard } | null {
  const clipboard = noteSelectionCopy(spans, selected);
  if (!clipboard) return null;
  return {
    remaining: spans.filter((_, idx) => !selected.has(idx)).map((span) => ({ ...span })),
    clipboard
  };
}

/**
 * Paste relative note content at `tick`, snapped to the note grid.
 * Overlaps are allowed; nothing is slid backwards, and a paste that would
 * exceed the editor is rejected instead of silently truncating notes.
 */
export function noteClipboardPaste(
  spans: readonly StudioNoteSpan[],
  clipboard: NoteClipboard | null,
  tick: number,
  limit: number,
  grid: number
): { spans: StudioNoteSpan[]; selected: number[] } {
  if (!clipboard?.spans.length) throw new Error("Nothing to paste.");
  const start = Math.max(0, snap(tick, grid));
  const longest = Math.max(...clipboard.spans.map((span) => span.endTick));
  if (start + longest > limit) {
    throw new Error("Extend the MIDI region or arrangement before pasting these notes.");
  }
  const base = spans.length;
  const pasted = clipboard.spans.map((span) => ({
    ...span,
    startTick: span.startTick + start,
    endTick: span.endTick + start
  }));
  return {
    spans: [...spans.map((span) => ({ ...span })), ...pasted],
    selected: pasted.map((_, idx) => base + idx)
  };
}
