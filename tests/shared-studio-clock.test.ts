import { expect, test } from "bun:test";
import { beatAtFrame } from "../src/studio/shared-studio-clock";

test("projects renderer frames across exact loop and song boundaries", () => {
  const position = { beat: 7, frame: 100, playing: true, cycle: 3 };
  const loop = { bpm: 120, loop: true, loopStart: 4, loopEnd: 8, endBeat: 8 };
  for (const rate of [44100, 48000]) {
    const samplesPerBeat = rate / 2;
    const boundary = position.frame + samplesPerBeat;
    expect(beatAtFrame(boundary - 1, rate, position, loop)).toBeCloseTo(8 - 1 / samplesPerBeat, 10);
    expect(beatAtFrame(boundary, rate, position, loop)).toBe(4);
    expect(beatAtFrame(boundary + 9 * samplesPerBeat, rate, position, loop)).toBe(5);
    expect(beatAtFrame(boundary + samplesPerBeat, rate, position, { ...loop, loop: false })).toBe(8);
    expect(beatAtFrame(boundary, rate, { ...position, playing: false }, loop)).toBe(7);
  }
});
