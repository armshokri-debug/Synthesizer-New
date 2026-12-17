import { describe, expect, test } from "bun:test";
import { estimateMidiCaptureTime } from "../src/studio/midi-input-clock";

describe("MIDI input render-clock estimate", () => {
  test("removes short dispatch delay in seconds", () => {
    expect(estimateMidiCaptureTime(980, 1000, 12, 11)).toBeCloseTo(11.98, 8);
    expect(estimateMidiCaptureTime(0, 20, 2, 1)).toBeCloseTo(1.98, 8);
  });
  test("retains callback time for missing, invalid, future and stale input", () => {
    for (const value of [undefined, NaN, Infinity, -1, 1001, 899]) {
      expect(estimateMidiCaptureTime(value, 1000, 12, 11)).toBe(12);
    }
  });
  test("does not backdate across a tempo, loop, recording or ordering boundary", () => {
    expect(estimateMidiCaptureTime(980, 1000, 12, 11.99)).toBe(12);
    expect(estimateMidiCaptureTime(980, 1000, 0.01, 0)).toBe(0.01);
  });
});
