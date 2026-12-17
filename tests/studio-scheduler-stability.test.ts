import { describe, expect, test } from "bun:test";
import { SY1StudioEngine, type ScheduledDispatchRecord } from "../src/studio/studio-engine";
import { patternFrom } from "../src/engine/drums";
import { STUDIO_PPQ } from "../src/studio/types";

function fixture(bpm = 120) {
  let now = 10;
  const engine = new SY1StudioEngine({ isolatedTempo: true, initialBpm: bpm, clockNow: () => now });
  const track = engine.getFocusedTrack();
  engine.setTrackMachine(track.id, "kerman");
  engine.setBars(1); engine.setLoopRange(1, 1); engine.setLoopEnabled(true);
  const bank = track.getTrackDrumBank();
  bank.patterns[bank.selected] = patternFrom(16, {kick: "x...x"});
  track.setTrackDrumBank(bank); track.setParam("drumSwing", 0);
  engine.insertDrumPattern(track.id, 0);
  const hits: ScheduledDispatchRecord[] = [];
  engine.setDispatchObserver(e => { if (e.trackId === track.id && e.event.type === "noteOn") hits.push(e); });
  return { engine, hits, setTime: (t: number) => { now = t; }, step: (t: number) => { now = t; engine.stepScheduler(t); } };
}

describe("Studio scheduler stability", () => {
  for (const bpm of [60, 120, 180]) {
    test("eight loop passes retain event count and clock phase at " + bpm + " BPM", async () => {
      const { engine, hits, step } = fixture(bpm);
      try {
        await engine.play();
        const beat = 60 / bpm, bar = 4 * beat, end = 10 + 8 * bar - 0.2;
        for (let i=1; 10+i*0.02<end; i++) step(10+i*0.02);
        step(end);
        expect(hits.length).toBe(16);
        for (let i=0;i<hits.length;i++) {
          expect(hits[i].event.tick).toBe(i%2===0 ? 0 : STUDIO_PPQ);
          expect(hits[i].audioTime).toBeCloseTo(10+Math.floor(i/2)*bar+(i%2)*beat, 5);
        }
      } finally { engine.dispose(); }
    });
  }

  test("suspended transport does not dispatch a new lookahead window", async () => {
    const { engine, hits, step, setTime } = fixture();
    try {
      await engine.play();
      step(10.2);
      engine.handleAudioContextStateChange("suspended",10.2);
      const before = hits.length;
      step(10.45);
      expect(hits.length).toBe(before);
      setTime(10.45);
      engine.handleAudioContextStateChange("running",10.45);
      step(10.55);
      expect(hits.filter(e=>e.event.tick===STUDIO_PPQ).length).toBe(1);
      expect(hits.find(e=>e.event.tick===STUDIO_PPQ)?.audioTime).toBeCloseTo(10.5,5);
    } finally { engine.dispose(); }
  });
});


test("count-in interruption rebuilds lookahead without advancing the recording origin", async () => {
  const { engine, hits, step, setTime } = fixture();
  try {
    engine.setRecordingSettings({countIn:true});
    await engine.record({midiOnly:true});
    step(10.5);
    engine.handleAudioContextStateChange("interrupted",10.5);
    const before=hits.length;
    step(10.5);
    expect(hits.length).toBe(before);
    setTime(10.5);
    engine.handleAudioContextStateChange("running",10.5);
    for(let i=1;i<=85;i++)step(10.5+i*.02);
    expect(hits.filter(e=>e.event.tick===0).length).toBe(1);
    expect(hits.find(e=>e.event.tick===0)?.audioTime).toBeCloseTo(12,5);
  } finally {engine.dispose();}
});
