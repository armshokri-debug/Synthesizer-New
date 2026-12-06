import { describe, expect, test } from "bun:test";
import {
  REGION_HISTORY_ENTRY_LIMIT,
  REGION_HISTORY_MEMORY_BUDGET,
  setRegionHistoryBudgetForTest
} from "../src/studio/region-editor";
import {
  STUDIO_TRACK_HISTORY_LIMIT,
  STUDIO_TRACK_HISTORY_MEMORY_BUDGET,
  SY1StudioEngine
} from "../src/studio/studio-engine";

function setup() {
  return new SY1StudioEngine({ isolatedTempo: true, initialBpm: 120, clockNow: () => 0 });
}

function notes(count: number, start = 0) {
  return Array.from({ length: count }, (_, i) => ({
    midi: 60 + (i % 12),
    startTick: start + i * 120,
    endTick: start + i * 120 + 60,
    velocity: 0.7
  }));
}

describe("Studio track management", () => {
  test("a deleted track keeps its regions, instrument and mixer state for Undo", () => {
    const engine = setup();
    const track = engine.getFocusedTrack();
    engine.setTrackMachine(track.id, "tabriz");
    track.replaceNoteSpans(notes(4));
    engine.setTrackVolume(track.id, 0.42);
    engine.setTrackPan(track.id, -0.5);
    engine.setTrackMute(track.id, true);
    const added = engine.addTrack("moogBass")!;
    const ids = engine.getTracks().map(t => t.id);
    expect(ids).toEqual(["track-1", "track-2", "track-3"]);
    engine.setFocusedTrack(added.id);

    engine.removeTrack(track.id);
    expect(engine.getTracks().map(t => t.id)).toEqual(["track-2", "track-3"]);
    expect(engine.getFocusedTrack().id).toBe(added.id);
    expect(engine.canUndoEdit()).toBe(true);

    expect(engine.undoEdit()).toBe(true);
    const restored = engine.getTrack(track.id)!;
    expect(engine.getTracks().map(t => t.id)).toEqual(["track-1", "track-2", "track-3"]);
    expect(engine.getFocusedTrack().id).toBe(added.id);
    expect(restored.machineId).toBe("tabriz");
    expect(restored.volume).toBeCloseTo(0.42, 5);
    expect(restored.pan).toBeCloseTo(-0.5, 5);
    expect(restored.mute).toBe(true);
    expect(restored.events.filter(e => e.type === "noteOn").length).toBe(4);

    expect(engine.redoEdit()).toBe(true);
    expect(engine.getTracks().some(t => t.id === track.id)).toBe(false);
    engine.dispose();
  });

  test("Undo and Redo order track creation against later track and MIDI edits", () => {
    const engine = setup();
    const added = engine.addTrack()!;
    engine.setFocusedTrack(added.id);
    engine.setTrackVolume(added.id, 0.25);
    const before = engine.addTrack("warmPad")!;
    expect(engine.getTracks().length).toBe(4);

    expect(engine.undoEdit()).toBe(true);
    expect(engine.getTracks().some(t => t.id === before.id)).toBe(false);
    expect(engine.redoEdit()).toBe(true);
    expect(engine.getTracks().some(t => t.id === before.id)).toBe(true);
    expect(engine.getTrack(added.id)!.volume).toBeCloseTo(0.25, 5);

    engine.regions.create(added.id, 0);
    expect(engine.regions.canUndo()).toBe(true);
    expect(engine.undoEdit()).toBe(true);
    expect(engine.regions.regions(added.id)).toEqual([]);
    expect(engine.getTracks().length).toBe(4);
    engine.dispose();
  });

  test("the last required track cannot be deleted and recording blocks deletion", () => {
    const engine = setup();
    const [first] = engine.getTracks().map(t => t.id);
    engine.removeTrack(first);
    expect(engine.getTracks().length).toBe(1);
    let lastTrackError = "";
    try {
      engine.removeTrack(engine.getTracks()[0].id);
    } catch (error) {
      lastTrackError = error instanceof Error ? error.message : String(error);
    }
    expect(lastTrackError).toBe("Keep at least one track.");
    engine.dispose();
  });

  test("a deleted track keeps its region history for Undo and its clipboard is retired", () => {
    const engine = setup();
    const track = engine.getFocusedTrack();
    engine.regions.create(track.id, 0);
    expect(engine.regions.canUndo()).toBe(true);
    engine.regions.copy();
    expect(engine.regions.canPaste()).toBe(true);

    engine.addTrack("softKeys");
    engine.removeTrack(track.id);
    expect(engine.regions.canPaste()).toBe(false);
    expect(engine.regions.canUndo()).toBe(true);
    expect(engine.undoEdit()).toBe(true);
    expect(engine.getTrack(track.id)).toBeDefined();
    expect(engine.getTracks().length).toBe(3);
    // The added track's creation is newer than the region edit.
    expect(engine.undoEdit()).toBe(true);
    expect(engine.getTracks().length).toBe(2);
    // The region edit from before the deletion is still valid history.
    expect(engine.undoEdit()).toBe(true);
    expect(engine.regions.regions(track.id)).toEqual([]);
    expect(engine.getTracks().length).toBe(2);
    engine.dispose();
  });

  test("a new track never reuses a deleted track's ID", () => {
    const engine = setup();
    const first = engine.getTracks()[0].id;
    engine.addTrack();
    engine.removeTrack(first);
    const added = engine.addTrack()!;
    expect(added.id).toBe("track-4");
    expect(new Set(engine.getTracks().map(t => t.id)).size).toBe(engine.getTracks().length);
    expect(engine.getTracks().map(t => t.id)).toEqual(["track-2", "track-3", "track-4"]);
    engine.dispose();
  });

  test("a new edit invalidates both Redo stacks, whichever kind it is", () => {
    const engine = setup();
    const track = engine.getFocusedTrack();
    engine.regions.create(track.id, 0);
    expect(engine.undoEdit()).toBe(true);
    expect(engine.canRedoEdit()).toBe(true);
    engine.addTrack("yazd");
    expect(engine.canRedoEdit()).toBe(false);

    expect(engine.undoEdit()).toBe(true);
    expect(engine.canRedoEdit()).toBe(true);
    engine.regions.create(track.id, 1920);
    expect(engine.canRedoEdit()).toBe(false);
    engine.dispose();
  });

  test("project creation and loading reset both histories", async () => {
    const engine = setup();
    const track = engine.getFocusedTrack();
    engine.regions.create(track.id, 0);
    engine.addTrack();
    engine.undoEdit();
    expect(engine.canUndoEdit()).toBe(true);
    expect(engine.canRedoEdit()).toBe(true);
    const next = await engine.createNewProject({ name: "Reset" });
    expect(next.tracks.length).toBe(2);
    expect(engine.canUndoEdit()).toBe(false);
    expect(engine.canRedoEdit()).toBe(false);
    expect(engine.getTrackHistorySize()).toBe(0);

    engine.addTrack();
    engine.undoEdit();
    expect(engine.canRedoEdit()).toBe(true);
    await engine.loadProject(next);
    expect(engine.canUndoEdit()).toBe(false);
    expect(engine.canRedoEdit()).toBe(false);
    expect(engine.getUndoRetainedBytes()).toBe(0);
    engine.dispose();
  });

  test("Undo memory is reported and bounded after many edits and track cycles", () => {
    const engine = setup();
    engine.setBars(64);
    const track = engine.getFocusedTrack();
    track.replaceNoteSpans(notes(60));
    for (let i = 0; i < REGION_HISTORY_ENTRY_LIMIT + 20; i++) {
      engine.regions.create(track.id, i * 480);
    }
    expect(engine.regions.retainedMemoryBytes()).toBeLessThanOrEqual(REGION_HISTORY_MEMORY_BUDGET);
    expect(engine.regions.retainedMemoryBytes()).toBeGreaterThan(0);
    for (let i = 0; i < 40; i++) if (!engine.addTrack()) break;
    while (engine.getTracks().length > 2) engine.removeTrack(engine.getTracks().at(-1)!.id);
    expect(engine.getTracks().length).toBe(2);
    expect(engine.getTrackHistorySize()).toBeLessThanOrEqual(STUDIO_TRACK_HISTORY_LIMIT);
    expect(engine.getUndoRetainedBytes()).toBeLessThanOrEqual(
      REGION_HISTORY_MEMORY_BUDGET + STUDIO_TRACK_HISTORY_MEMORY_BUDGET);
    engine.dispose();
  });
});

describe("Track history regressions", () => {
  test("deleting the highest track never hands its ID to a new track", () => {
    const engine = setup();
    engine.addTrack();
    const highest = engine.getTracks().at(-1)!;
    engine.removeTrack(highest.id);
    const added = engine.addTrack()!;
    expect(highest.id).toBe("track-3");
    expect(added.id).toBe("track-4");
    engine.dispose();
  });

  test("Redo replays the lower sequence first across both stacks", () => {
    const engine = setup();
    const added = engine.addTrack()!;
    engine.setFocusedTrack(added.id);
    engine.regions.create(added.id, 0);
    expect(engine.undoEdit()).toBe(true);
    expect(engine.undoEdit()).toBe(true);
    expect(engine.canRedoEdit()).toBe(true);
    const before = engine.getTracks().length;
    expect(engine.redoEdit()).toBe(true);
    expect(engine.getTracks().length).toBe(before + 1);
    expect(engine.regions.regions(added.id).length).toBe(0);
    expect(engine.redoEdit()).toBe(true);
    expect(engine.regions.regions(added.id).length).toBe(1);
    engine.dispose();
  });

  test("an unretained oversized edit still invalidates both Redo stacks", () => {
    const engine = setup();
    const track = engine.getFocusedTrack();
    engine.addTrack();
    expect(engine.undoEdit()).toBe(true);
    expect(engine.canRedoEdit()).toBe(true);
    setRegionHistoryBudgetForTest(1024);
    try {
      track.replaceNoteSpans(notes(40));
      engine.regions.create(track.id, 0);
    } finally {
      setRegionHistoryBudgetForTest(REGION_HISTORY_MEMORY_BUDGET);
    }
    expect(engine.canUndoEdit()).toBe(false);
    expect(engine.canRedoEdit()).toBe(false);
    engine.dispose();
  });
});
