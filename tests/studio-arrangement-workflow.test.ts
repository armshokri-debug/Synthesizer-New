import { describe, expect, test } from "bun:test";
import { SY1StudioEngine } from "../src/studio/studio-engine";
import { applyDeleteTime, applyInsertTime } from "../src/studio/region-editor";
import { flattenRegions, regionFromEvents, type MidiRegion } from "../src/studio/midi-regions";
import { STUDIO_TICKS_PER_BAR, type StudioMidiEvent } from "../src/studio/types";

const bar = STUDIO_TICKS_PER_BAR;

const phrase: StudioMidiEvent[] = [
  { type: "cc", tick: 0, cc: 64, value: 127 },
  { type: "noteOn", tick: 120, midi: 60, velocity: 0.7 },
  { type: "cc", tick: 240, cc: 1, value: 70 },
  { type: "pitchBend", tick: 360, value: 0.25 },
  { type: "noteOff", tick: 720, midi: 60 },
  { type: "cc", tick: 840, cc: 64, value: 0 },
  { type: "noteOn", tick: 1080, midi: 66, velocity: 0.4 },
  { type: "noteOff", tick: 1440, midi: 66 }
];

const hit: StudioMidiEvent[] = [
  { type: "noteOn", tick: 0, midi: 72, velocity: 0.5 },
  { type: "noteOff", tick: 480, midi: 72 }
];

function regionOf(trackId: string, events: StudioMidiEvent[], id = `${trackId}-r`): MidiRegion {
  return regionFromEvents(trackId, id, events, bar * 8);
}

describe("ripple insert time (pure)", () => {
  test("shifts regions at or after the tick and leaves earlier regions alone", () => {
    const before = { ...regionOf("t1", phrase, "a"), startTick: bar };
    const early = { ...regionOf("t1", hit, "b"), startTick: 0, length: 480 };
    const out = applyInsertTime([early, before], bar, bar);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual(early);
    expect(out[1].id).toBe("a");
    expect(out[1].startTick).toBe(bar * 2);
    expect(out[1].offset).toBe(0);
  });

  test("splits a spanning region with offset continuity and a fresh id", () => {
    const region = regionOf("t1", phrase, "a");
    const out = applyInsertTime([region], 960, 480);
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe("a");
    expect(out[0].length).toBe(960);
    expect(out[0].offset).toBe(0);
    expect(out[1].id).not.toBe("a");
    expect(out[1].startTick).toBe(1440);
    expect(out[1].length).toBe(960);
    expect(out[1].offset).toBe(960);
    // The right part keeps playing the exact source continuation:
    // source tick 1080 sits 120 ticks into the right part, which starts at 1440.
    const shifted = flattenRegions(out).filter(event => event.type === "noteOn" && event.midi === 66);
    expect(shifted.map(event => event.tick)).toEqual([1560]);
    expect(flattenRegions(out).filter(event => event.type === "noteOn" && event.midi === 60))
      .toEqual([{ type: "noteOn", tick: 120, midi: 60, velocity: 0.7 }]);
  });

  test("splits a looped region and keeps its loop window continuous", () => {
    const region = { ...regionOf("t1", hit, "a"), length: bar * 4, loop: true };
    const out = applyInsertTime([region], bar * 2, 480);
    expect(out).toHaveLength(2);
    expect(out[1].offset).toBe(region.offset + bar * 2);
    expect(out[1].loop).toBe(true);
    expect(out[1].length).toBe(bar * 2);
    // Source events replay on both sides of the inserted gap.
    const ons = flattenRegions(out).filter(event => event.type === "noteOn");
    expect(ons.length).toBeGreaterThanOrEqual(4);
  });

  test("non-positive inserts are identity operations", () => {
    const regions = [regionOf("t1", phrase, "a")];
    expect(applyInsertTime(regions, 100, 0)).toEqual(regions);
    expect(applyInsertTime(regions, 100, -5)).toEqual(regions);
  });

  test("handles one hundred regions without losing or duplicating any", () => {
    const regions: MidiRegion[] = [];
    for (let i = 0; i < 100; i++) {
      regions.push({ ...regionOf("t1", hit, `r${i}`), startTick: i * bar });
    }
    const out = applyInsertTime(regions, bar * 50 + 240, 480);
    // The region spanning the cut splits once; everything else keeps its id.
    expect(out).toHaveLength(101);
    expect(new Set(out.map(region => region.id)).size).toBe(101);
    const shifted = out.filter(region => region.startTick > bar * 50);
    expect(shifted.every(region => region.startTick >= bar * 50 + 480)).toBe(true);
  });
});

describe("ripple delete time (pure)", () => {
  test("removes contained regions and shifts later ones left by the span", () => {
    const first = { ...regionOf("t1", hit, "a"), startTick: 0, length: 480 };
    const second = regionOf("t1", phrase, "b");
    second.startTick = bar;
    const out = applyDeleteTime([first, second], 0, bar);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("b");
    expect(out[0].startTick).toBe(0);
  });

  test("truncates a spanning region and rejoins its right part at the cut", () => {
    const region = regionOf("t1", phrase, "a");
    const out = applyDeleteTime([region], 480, 960);
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe("a");
    expect(out[0].length).toBe(480);
    expect(out[1].startTick).toBe(480);
    expect(out[1].offset).toBe(960);
    expect(out[1].length).toBe(960);
    // Source window after the cut continues exactly:
    // source tick 1080 sits 120 ticks into the rejoined part, which starts at 480.
    expect(flattenRegions(out).some(event => event.type === "noteOn" && event.midi === 66 && event.tick === 600)).toBe(true);
  });

  test("keeps the original id when only the right part survives", () => {
    const region = regionOf("t1", phrase, "a");
    const out = applyDeleteTime([region], 0, 960);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("a");
    expect(out[0].startTick).toBe(0);
    expect(out[0].offset).toBe(960);
    expect(out[0].length).toBe(960);
  });

  test("empty spans are identity operations", () => {
    const regions = [regionOf("t1", phrase, "a")];
    expect(applyDeleteTime(regions, 480, 480)).toEqual(regions);
    expect(applyDeleteTime(regions, 960, 480)).toEqual(regions);
  });
});

describe("arrangement ripple through the editor", () => {
  function setup() {
    let time = 0;
    const engine = new SY1StudioEngine({ isolatedTempo: true, initialBpm: 120, clockNow: () => time });
    const a = engine.getTracks()[0];
    const b = engine.getTracks()[1];
    a.setEvents(phrase);
    // Track B starts after the ripple point so a whole-region shift is observable.
    b.setEvents(hit.map(event => ({ ...event, tick: event.tick + bar * 2 })));
    const editor = engine.regions;
    editor.select(editor.regions(a.id)[0].id);
    return { engine, a, b, editor };
  }

  test("insert time moves every track at once and undoes atomically", () => {
    const { engine, a, b, editor } = setup();
    const beforeA = a.events, beforeB = b.events;
    editor.insertTime(960, 480);
    const regionsA = editor.regions(a.id);
    expect(regionsA).toHaveLength(2);
    expect(regionsA[0].length).toBe(960);
    expect(regionsA[1].startTick).toBe(1440);
    expect(regionsA[1].offset).toBe(960);
    expect(editor.regions(b.id)).toHaveLength(1);
    expect(editor.regions(b.id)[0].startTick).toBe(bar * 2 + 480);
    expect(b.events.filter(event => event.type === "noteOn").map(event => event.tick)).toEqual([bar * 2 + 480]);
    expect(editor.selection()).toContain(regionsA[0].id);
    // Undo restores both tracks exactly; redo re-applies.
    editor.undo();
    expect(a.events).toEqual(beforeA);
    expect(b.events).toEqual(beforeB);
    editor.redo();
    expect(b.events.filter(event => event.type === "noteOn").map(event => event.tick)).toEqual([bar * 2 + 480]);
    engine.dispose();
  });

  test("delete time cuts across tracks and undoes atomically", () => {
    const { engine, a, b, editor } = setup();
    editor.deleteTime(480, 960);
    const regionsA = editor.regions(a.id);
    expect(regionsA).toHaveLength(2);
    expect(regionsA[1].offset).toBe(960);
    expect(regionsA[1].startTick).toBe(480);
    expect(editor.regions(b.id)).toHaveLength(1);
    expect(editor.regions(b.id)[0].startTick).toBe(bar * 2 - 480);
    expect(flattenRegions(editor.regions(a.id)).some(event => event.type === "noteOn" && event.midi === 66 && event.tick === 600)).toBe(true);
    editor.undo();
    expect(a.events).toEqual(phrase);
    expect(b.events).toEqual(hit.map(event => ({ ...event, tick: event.tick + bar * 2 })));
    engine.dispose();
  });

  test("delete selected time span clears a whole selection and clears the selection", () => {
    const { engine, a, editor } = setup();
    expect(editor.selectionTimeSpan()).toEqual({ start: 0, end: bar });
    editor.selectAll(a.id);
    editor.deleteTime(0, bar);
    expect(editor.regions(a.id)).toHaveLength(0);
    expect(editor.selection()).toHaveLength(0);
    editor.undo();
    expect(editor.regions(a.id)).toHaveLength(1);
    engine.dispose();
  });

  test("ripple edits clamp the cut point and stay inside valid bounds", () => {
    const { engine, editor, a } = setup();
    // A tick before the start clamps to the arrangement start (content shifts right).
    editor.insertTime(-50, 480);
    expect(editor.regions(a.id)[0].startTick).toBe(480);
    editor.undo();
    // Zero and negative spans are rejected; regions never gain negative starts.
    for (const invalid of [() => editor.insertTime(960, 0), () => editor.deleteTime(bar, bar)]) {
      let rejected = false; try { invalid(); } catch { rejected = true; }
      expect(rejected).toBe(true);
    }
    expect(editor.regions(a.id).every(region => region.startTick >= 0 && region.length > 0)).toBe(true);
    engine.dispose();
  });
});
