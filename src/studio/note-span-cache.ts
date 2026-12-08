import type { StudioMidiEvent, StudioNoteSpan } from "./types";

const cache = new WeakMap<readonly StudioMidiEvent[], Map<string, StudioNoteSpan[]>>();
const MAX_ENTRIES_PER_EVENTS = 8;

/**
 * Reuse extracted note spans for an unchanged source event list.
 * Regions are edited immutably (a new event array is created), so the key is
 * the event array itself plus the visible window that produced the spans.
 * Copies are returned so a caller can sort or splice its own selection.
 */
export function cachedNoteSpans(
  events: readonly StudioMidiEvent[],
  key: string,
  compute: () => StudioNoteSpan[]
): StudioNoteSpan[] {
  let entries = cache.get(events);
  if (!entries) {
    entries = new Map();
    cache.set(events, entries);
  }
  let spans = entries.get(key);
  if (!spans) {
    spans = compute();
    entries.set(key, spans);
    while (entries.size > MAX_ENTRIES_PER_EVENTS) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }
  return spans.map((span) => ({ ...span }));
}
