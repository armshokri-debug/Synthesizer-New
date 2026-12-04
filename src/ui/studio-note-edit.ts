import type { StudioNoteSpan } from "../studio/types";

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export interface MarqueeBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function findNotesInMarquee(
  spans: readonly StudioNoteSpan[],
  midiToRowIndex: ReadonlyMap<number, number>,
  totalTicks: number,
  gridWidth: number,
  rowHeight: number,
  box: MarqueeBox
): Set<number> {
  const hits = new Set<number>();
  if (totalTicks <= 0 || gridWidth <= 0 || rowHeight <= 0) return hits;
  const x0 = Math.min(box.left, box.right);
  const x1 = Math.max(box.left, box.right);
  const y0 = Math.min(box.top, box.bottom);
  const y1 = Math.max(box.top, box.bottom);
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    const rowIdx = midiToRowIndex.get(s.midi);
    if (rowIdx === undefined) continue;
    const nLeft = (s.startTick / totalTicks) * gridWidth;
    const nWidth = Math.max(10, ((s.endTick - s.startTick) / totalTicks) * gridWidth);
    const nRight = nLeft + nWidth;
    const nTop = rowIdx * rowHeight + 2;
    const nBottom = nTop + Math.max(4, rowHeight - 4);
    if (nRight >= x0 && nLeft <= x1 && nBottom >= y0 && nTop <= y1) {
      hits.add(i);
    }
  }
  return hits;
}

export function computeQuantizedSelectionRemap(
  prevSpans: readonly StudioNoteSpan[],
  selectedIndices: ReadonlySet<number>,
  nextSpans: readonly StudioNoteSpan[],
  gridTicks: number,
  limitTicks: number
): Set<number> {
  const remapped = new Set<number>();
  if (selectedIndices.size === 0 || nextSpans.length === 0) return remapped;
  const grid = Math.max(1, Math.round(gridTicks));
  const limit = Math.max(1, Math.round(limitTicks));
  const maxStart = Math.max(0, Math.floor((limit - 1) / grid) * grid);
  const used = new Set<number>();
  selectedIndices.forEach((idx) => {
    const prev = prevSpans[idx];
    if (!prev) return;
    const targetStart = Math.max(0, Math.min(maxStart, Math.round(prev.startTick / grid) * grid));
    const targetEnd = Math.min(limit, targetStart + Math.max(1, prev.endTick - prev.startTick));
    const matchIdx = nextSpans.findIndex(
      (candidate, cIdx) =>
        !used.has(cIdx) &&
        candidate.midi === prev.midi &&
        candidate.startTick === targetStart &&
        candidate.endTick === targetEnd
    );
    if (matchIdx >= 0) {
      used.add(matchIdx);
      remapped.add(matchIdx);
    }
  });
  return remapped;
}

export function midiNoteLabel(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES[pc]}${oct}`;
}

export function snapTickValue(tick: number, snapTicks: number, mode: "round" | "floor" = "round"): number {
  if (snapTicks <= 0) return Math.max(0, Math.round(tick));
  const fn = mode === "floor" ? Math.floor : Math.round;
  return Math.max(0, fn(tick / snapTicks) * snapTicks);
}

/** Clamp a group as one unit so neither its note lengths nor its spacing changes. */
export function boundedNoteMove(
  spans: readonly StudioNoteSpan[], selected: readonly number[], anchorIndex: number,
  rowIndices: ReadonlyMap<number, number>, rowCount: number,
  rawDelta: number, rawRows: number, snap: number, totalTicks: number
): { tickShift: number; rowShift: number } {
  const anchor = spans[anchorIndex];
  const group = selected.map(i => spans[i]).filter(Boolean);
  if (!anchor || !group.length) return { tickShift: 0, rowShift: 0 };
  const minStart = Math.min(...group.map(n => n.startTick));
  const maxEnd = Math.max(...group.map(n => n.endTick));
  const wanted = snapTickValue(anchor.startTick + rawDelta, snap) - anchor.startTick;
  const tickShift = Math.max(-minStart, Math.min(totalTicks - maxEnd, wanted));
  const rows = selected.map(i => rowIndices.get(i)).filter((r): r is number => r !== undefined);
  const rowShift = rows.length ? Math.max(-Math.min(...rows), Math.min(rowCount - 1 - Math.max(...rows), rawRows)) : 0;
  return { tickShift, rowShift };
}

/** Re-select moved notes after the event layer sorts notes into time order. */
export function remapEditedSelection(
  edited: readonly StudioNoteSpan[], selected: ReadonlySet<number>, actual: readonly StudioNoteSpan[]
): Set<number> {
  const result = new Set<number>();
  for (const i of selected) {
    const n = edited[i];
    if (!n) continue;
    const index = actual.findIndex((a, j) => !result.has(j) && a.midi === n.midi &&
      a.startTick === n.startTick && a.endTick === n.endTick && Math.abs(a.velocity - n.velocity) < 1e-8);
    if (index >= 0) result.add(index);
  }
  return result;
}
