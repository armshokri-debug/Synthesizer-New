import { describe, expect, test } from "bun:test";
import { SY1StudioEngine } from "../src/studio/studio-engine";

function setup() {
  let now = 10;
  const engine = new SY1StudioEngine({
    isolatedTempo: true, initialBpm: 120,
    clockNow: () => now, midiPerformanceNow: () => now * 1000
  });
  const track = engine.getFocusedTrack();
  track.setParam("arpOn", "off");
  engine.setTrackArmed(track.id, true);
  engine.setLoopEnabled(false);
  engine.setRecordingSettings({ countIn: false, mode: "overdub" });
  return { engine, track, setTime: (value: number) => { now = value; } };
}

describe("Studio MIDI arrival capture", () => {
  test("records delayed note, bend and CC at source ticks without altering un-timestamped input", async () => {
    const { engine, track, setTime } = setup();
    try {
      await engine.record({ midiOnly: true });
      setTime(10.125); engine.liveNoteOn(72, 0.8, 0, 10100);
      setTime(10.25); engine.livePitchBend(0.25, 0, 10200);
      setTime(10.375); engine.liveCC(1, 64, 0, 10350);
      setTime(10.5); engine.liveNoteOff(72, 0, 10450);
      setTime(10.625); engine.liveNoteOn(74, 0.8);
      setTime(10.75); engine.liveNoteOff(74);
      setTime(10.8); await engine.stop();
      const notes = track.getNoteSpans(engine.getTotalTicks());
      expect(notes.map(n => [n.midi, n.startTick, n.endTick])).toEqual([[72,96,432],[74,600,720]]);
      expect(track.events.some(e => e.type === "pitchBend" && e.tick === 192 && e.value === 0.25)).toBe(true);
      expect(track.events.some(e => e.type === "cc" && e.tick === 336 && e.cc === 1 && e.value === 64)).toBe(true);
    } finally { engine.dispose(); }
  });

  test("does not backdate through a tempo epoch or reorder captured events", async () => {
    const { engine, track, setTime } = setup();
    try {
      await engine.record({ midiOnly: true });
      setTime(10.5); engine.setBpm(60);
      setTime(10.525); engine.liveNoteOn(72, 0.8, 0, 10490);
      setTime(10.55); engine.liveCC(1, 70, 0, 10510);
      setTime(10.75); engine.liveNoteOff(72);
      setTime(10.8); await engine.stop();
      const note = track.getNoteSpans(engine.getTotalTicks()).find(n => n.midi === 72);
      expect(note?.startTick).toBe(492);
      expect(note?.endTick).toBe(600);
      expect(track.events.some(e => e.type === "cc" && e.tick === 504 && e.cc === 1 && e.value === 70)).toBe(true);
    } finally { engine.dispose(); }
  });
});
