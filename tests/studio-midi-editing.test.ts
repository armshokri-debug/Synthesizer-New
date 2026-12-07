import { describe, expect, test } from "bun:test";
import { flattenRegions } from "../src/studio/midi-regions";
import {
  noteClipboardPaste,
  noteSelectionCopy,
  noteSelectionCut
} from "../src/studio/midi-note-clipboard";
import {
  humanizeNoteSpans,
  quantizeNoteSpans,
  swingNoteSpans
} from "../src/studio/midi-groove";
import { regionEditorNotes } from "../src/studio/midi-regions";
import { createStudioEngine } from "../src/studio/studio-engine";
import { STUDIO_TICKS_PER_BAR, type StudioNoteSpan } from "../src/studio/types";
import { applyVelocityRamp } from "../src/ui/studio-note-velocity";

const span = (midi: number, startTick: number, endTick: number, velocity = 0.8): StudioNoteSpan =>
  ({ midi, startTick, endTick, velocity });

describe("MIDI note clipboard", () => {
  test("copy keeps relative pitch, timing and velocity and ignores unselected notes", () => {
    const spans = [span(60, 100, 300, 0.5), span(64, 250, 500, 0.7), span(67, 900, 1000, 0.9)];
    const copied = noteSelectionCopy(spans, new Set([0, 2]));
    expect(copied?.spans).toEqual([span(60, 0, 200, 0.5), span(67, 800, 900, 0.9)]);
    expect(noteSelectionCopy(spans, new Set())).toBeNull();
  });

  test("paste places the group at the snapped playhead and allows overlaps", () => {
    const spans = [span(60, 0, 240), span(64, 120, 360)];
    const copied = noteSelectionCopy(spans, new Set([0, 1]))!;
    const pasted = noteClipboardPaste(spans, copied, 960, STUDIO_TICKS_PER_BAR * 2, 120);
    expect(pasted.spans.length).toBe(4);
    expect(pasted.spans[2]).toEqual(span(60, 960, 1200));
    expect(pasted.spans[3]).toEqual(span(64, 1080, 1320));
    expect(pasted.selected).toEqual([2, 3]);
  });

  test("paste rejects a destination that would exceed the editor instead of truncating", () => {
    const copied = noteSelectionCopy([span(60, 0, 900)], new Set([0]))!;
    let rejection = "";
    try { noteClipboardPaste([], copied, 1_200, 2_000, 120); }
    catch (error) { rejection = String(error); }
    expect(rejection).toContain("Extend");
  });

  test("cut returns the clipboard and the remaining notes atomically", () => {
    const spans = [span(60, 0, 120), span(64, 240, 360), span(67, 480, 600)];
    const cut = noteSelectionCut(spans, new Set([1]))!;
    expect(cut.remaining).toEqual([span(60, 0, 120), span(67, 480, 600)]);
    expect(cut.clipboard.spans).toEqual([span(64, 0, 120)]);
  });
});

describe("Groove editing", () => {
  test("partial quantization keeps original feel and preserves note duration", () => {
    const spans = [span(60, 138, 390), span(64, 505, 760)];
    const half = quantizeNoteSpans(spans, new Set([0]), 120, 50, STUDIO_TICKS_PER_BAR * 2);
    expect(half.changed).toBe(1);
    expect(half.spans[0].startTick).toBe(129);
    expect(half.spans[0].endTick - half.spans[0].startTick).toBe(252);
    expect(half.spans[1]).toEqual(spans[1]);
    const full = quantizeNoteSpans(spans, null, 120, 100, STUDIO_TICKS_PER_BAR * 2);
    expect(full.spans.map((n) => n.startTick)).toEqual([120, 480]);
    expect(full.spans.map((n) => n.endTick - n.startTick)).toEqual([252, 255]);
    expect(quantizeNoteSpans(spans, null, 120, 0, STUDIO_TICKS_PER_BAR * 2).changed).toBe(0);
  });

  test("swing delays only odd subdivisions and never changes duration", () => {
    const spans = [span(60, 120, 240), span(64, 240, 360), span(67, 360, 480)];
    const result = swingNoteSpans(spans, null, 120, 50, STUDIO_TICKS_PER_BAR);
    expect(result.changed).toBe(2);
    expect(result.spans.map((n) => n.startTick)).toEqual([150, 240, 390]);
    expect(result.spans.map((n) => n.endTick - n.startTick)).toEqual([120, 120, 120]);
    expect(swingNoteSpans(spans, null, 120, 0, STUDIO_TICKS_PER_BAR).changed).toBe(0);
  });

  test("zero-range and timing-only humanization preserve exact velocity", () => {
    const spans = [span(60, 120, 240, 0.612345)];
    expect(humanizeNoteSpans(spans, null, 0, 0, 7, STUDIO_TICKS_PER_BAR)).toEqual({ spans, changed: 0 });
    expect(humanizeNoteSpans(spans, null, 8, 0, 7, STUDIO_TICKS_PER_BAR).spans[0].velocity).toBe(spans[0].velocity);
  });

  test("humanize is deterministic, bounded and keeps timing inside the editor", () => {
    const spans = Array.from({ length: 12 }, (_, i) => span(60 + (i % 4), i * 120, i * 120 + 90, 0.6));
    const first = humanizeNoteSpans(spans, null, 4, 8, 7, STUDIO_TICKS_PER_BAR);
    const second = humanizeNoteSpans(spans, null, 4, 8, 7, STUDIO_TICKS_PER_BAR);
    expect(second.spans).toEqual(first.spans);
    expect(first.changed).toBeGreaterThan(0);
    expect(first.spans.every((n) => n.startTick >= 0 && n.endTick <= STUDIO_TICKS_PER_BAR)).toBe(true);
    expect(first.spans.every((n) => n.velocity > 0 && n.velocity <= 1)).toBe(true);
    expect(first.spans.every((n) => n.endTick > n.startTick)).toBe(true);
    const different = humanizeNoteSpans(spans, null, 4, 8, 8, STUDIO_TICKS_PER_BAR);
    expect(different.spans).not.toEqual(first.spans);
  });
});

describe("Velocity ramps", () => {
  test("a ramp interpolates in time order without touching pitch or timing", () => {
    const spans = [span(60, 480, 600), span(64, 0, 120), span(67, 240, 360)];
    const ramped = applyVelocityRamp(spans, new Set([0, 1, 2]), 20, 110);
    expect(Math.round(ramped[1].velocity * 127)).toBe(20);
    expect(Math.round(ramped[2].velocity * 127)).toBe(65);
    expect(Math.round(ramped[0].velocity * 127)).toBe(110);
    for (let i = 0; i < spans.length; i++) {
      expect([ramped[i].midi, ramped[i].startTick, ramped[i].endTick]).toEqual([spans[i].midi, spans[i].startTick, spans[i].endTick]);
    }
  });
});

describe("Editing integration and note-span cache", () => {
  test("an extracted note window is cached without exposing its array or objects", () => {
    const engine = createStudioEngine({ isolatedTempo: true });
    const track = engine.getFocusedTrack();
    engine.replaceTrackNotes(track.id, [span(60, 0, 240), span(64, 240, 480)]);
    const region = engine.regions.regions(track.id)[0];
    const first = regionEditorNotes(region);
    first.pop();
    if (first[0]) first[0].midi = 127;
    const second = regionEditorNotes(region);
    expect(second.map((n) => n.midi)).toEqual([60, 64]);
    engine.dispose();
  });

  test("copy, cut and paste are single undoable note edits that preserve controllers", () => {
    const engine = createStudioEngine({ isolatedTempo: true });
    const track = engine.getFocusedTrack();
    track.addEvent({ type: "cc", cc: 64, tick: 120, value: 90 });
    engine.replaceTrackNotes(track.id, [span(60, 0, 240), span(64, 240, 480)]);
    const clipboard = noteSelectionCopy(track.getNoteSpans(engine.getTotalTicks()), new Set([0]))!;
    const before = track.getNoteSpans(engine.getTotalTicks());
    const cut = noteSelectionCut(before, new Set([0]))!;
    engine.replaceTrackNotes(track.id, cut.remaining);
    expect(track.getNoteSpans(engine.getTotalTicks()).length).toBe(1);
    expect(track.events.some((event) => event.type === "cc" && event.cc === 64)).toBe(true);
    engine.regions.undo();
    expect(track.getNoteSpans(engine.getTotalTicks()).length).toBe(2);
    engine.regions.redo();
    expect(track.getNoteSpans(engine.getTotalTicks()).length).toBe(1);
    const spans = track.getNoteSpans(engine.getTotalTicks());
    const pasted = noteClipboardPaste(spans, clipboard, 960, engine.getTotalTicks(), 120);
    engine.replaceTrackNotes(track.id, pasted.spans);
    expect(track.getNoteSpans(engine.getTotalTicks()).length).toBe(2);
    engine.regions.undo();
    expect(track.getNoteSpans(engine.getTotalTicks()).length).toBe(1);
    engine.dispose();
  });

  test("overlapping copied notes keep one clean playback retrigger per pitch", () => {
    const engine = createStudioEngine({ isolatedTempo: true });
    const track = engine.getFocusedTrack();
    engine.regions.create(track.id, 0);
    engine.regions.editNotes(track.id, [span(60, 0, 480), span(60, 120, 360)]);
    const region = engine.regions.current(track.id)!;
    const playback = flattenRegions([region]);
    expect(playback.filter((event) => event.type === "noteOn" && event.midi === 60).length).toBe(2);
    expect(playback.filter((event) => event.type === "noteOff" && event.midi === 60 && event.tick === 120).length).toBe(1);
    engine.dispose();
  });

  test("trimmed and looped regions keep source offsets through resize, split and duplicate", () => {
    const engine = createStudioEngine({ isolatedTempo: true });
    const track = engine.getFocusedTrack();
    engine.regions.create(track.id, 0);
    engine.regions.editNotes(track.id, [span(60, 0, 240), span(64, 240, 480)]);
    const original = engine.regions.current(track.id)!;
    engine.regions.resize(original.id, "left", 240);
    const trimmed = engine.regions.current(track.id)!;
    expect(trimmed.startTick).toBe(240);
    expect(trimmed.offset).toBe(240);
    expect(regionEditorNotes(trimmed).map((n) => n.midi)).toEqual([64]);
    engine.regions.resize(trimmed.id, "loop", STUDIO_TICKS_PER_BAR * 3);
    const looped = engine.regions.current(track.id)!;
    expect(looped.loop).toBe(true);
    expect(looped.length).toBe(STUDIO_TICKS_PER_BAR * 3 - 240);
    const loopedNotes = regionEditorNotes(looped);
    expect(loopedNotes.map((n) => n.midi)).toEqual([64]);
    expect(flattenRegions([looped]).filter((event) => event.type === "noteOn" && event.midi === 64).length).toBeGreaterThan(1);
    engine.regions.duplicate();
    expect(engine.regions.regions(track.id).length).toBe(2);
    engine.regions.undo();
    expect(engine.regions.regions(track.id).length).toBe(1);
    engine.regions.undo();
    expect(engine.regions.current(track.id)!.loop).toBe(false);
    expect(engine.regions.current(track.id)!.offset).toBe(240);
    engine.dispose();
  });

  test("region split, trim and loop preserve source notes and undo atomically", () => {
    const engine = createStudioEngine({ isolatedTempo: true });
    const track = engine.getFocusedTrack();
    engine.regions.create(track.id, 0);
    engine.regions.editNotes(track.id, [span(60, 0, 240), span(64, 240, 480)]);
    const original = engine.regions.current(track.id)!;
    expect(original.id).toBe(engine.regions.regions(track.id)[0].id);
    engine.regions.split(240);
    expect(engine.regions.regions(track.id).length).toBe(2);
    const right = engine.regions.regions(track.id)[1];
    expect(right.offset).toBe(240);
    expect(regionEditorNotes(right).map((n) => n.midi)).toEqual([64]);
    expect(regionEditorNotes(engine.regions.regions(track.id)[0]).map((n) => n.midi)).toEqual([60]);
    engine.regions.undo();
    expect(engine.regions.regions(track.id).length).toBe(1);
    expect(regionEditorNotes(engine.regions.current(track.id)!).map((n) => n.midi)).toEqual([60, 64]);
    engine.dispose();
  });
});
