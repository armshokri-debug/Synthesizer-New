import { describe, expect, test } from "bun:test";
import {
  clampValue, customParamDef, evaluateLane, mixerParamDefs, normalizePoints,
  paramKey, snapAutoTick, splitParamKey, wrapLoopTick,
  type AutomationPoint
} from "../src/studio/automation/model";

const volume = mixerParamDefs()[0]; // 0..1, default 1
const pan = mixerParamDefs()[1];    // -1..1, default 0

const points: AutomationPoint[] = [
  { tick: 0, value: 0.2, curve: "linear" },
  { tick: 960, value: 0.8, curve: "linear" },
  { tick: 1920, value: 0.5, curve: "stepped" },
  { tick: 2880, value: 1, curve: "linear" }
];

describe("automation model — evaluation", () => {
  test("empty lanes evaluate to the parameter default", () => {
    expect(evaluateLane([], volume, 500).value).toBe(1);
    expect(evaluateLane([], pan, 500).value).toBe(0);
  });

  test("holds the first point before the timeline start and the last point after the end", () => {
    expect(evaluateLane(points, volume, -50).value).toBe(0.2);
    expect(evaluateLane(points, volume, 5000).value).toBe(1);
  });

  test("linear interpolation is exact at and between points", () => {
    expect(evaluateLane(points, volume, 0).value).toBe(0.2);
    expect(evaluateLane(points, volume, 480).value).toBeCloseTo(0.5, 10);
    expect(evaluateLane(points, volume, 960).value).toBe(0.8);
    // 0.8 -> 0.5 across [960, 1920]: at 1200 the ramp is 240/960 through.
    expect(evaluateLane(points, volume, 1200).value).toBeCloseTo(0.725, 10);
    // One tick before the stepped boundary: 0.8 - 0.3 * (959/960).
    expect(evaluateLane(points, volume, 1919).value).toBeCloseTo(0.5003125, 9);
  });

  test("stepped points hold their value until the next point", () => {
    expect(evaluateLane(points, volume, 1920).value).toBe(0.5);
    expect(evaluateLane(points, volume, 2400).value).toBe(0.5);
    expect(evaluateLane(points, volume, 2879).value).toBe(0.5);
    expect(evaluateLane(points, volume, 2880).value).toBe(1);
  });

  test("evaluation is binary-search deterministic for large lanes", () => {
    const dense: AutomationPoint[] = [];
    for (let i = 0; i < 4096; i++) {
      dense.push({ tick: i * 12, value: (i % 2) / 2 + 0.25, curve: "linear" });
    }
    expect(evaluateLane(dense, volume, 12 * 100).value).toBe(0.25);
    expect(evaluateLane(dense, volume, 12 * 100 + 6).value).toBeCloseTo(0.5, 10);
  });
});

describe("automation model — normalization and keys", () => {
  test("sorts by tick, collapses same-tick duplicates (last write wins) and clamps values", () => {
    const out = normalizePoints(volume, [
      { tick: 240, value: 5, curve: "linear" },
      { tick: 120, value: 0.5, curve: "stepped" },
      { tick: 120, value: 0.25, curve: "linear" },
      { tick: 480, value: 0.4, curve: "linear" }
    ], 1920);
    expect(out.map(point => point.tick)).toEqual([120, 240, 480]);
    expect(out[0]).toEqual({ tick: 120, value: 0.25, curve: "linear" });
    expect(out[1].value).toBe(1);
    expect(out[2].value).toBe(0.4);
  });

  test("clamps out-of-range and non-finite values to the parameter definition", () => {
    expect(clampValue(pan, 2)).toBe(1);
    expect(clampValue(pan, -3)).toBe(-1);
    expect(clampValue(pan, Number.NaN)).toBe(0);
    expect(clampValue(volume, 0.42)).toBeCloseTo(0.42, 10);
  });

  test("param keys round-trip and reject malformed keys", () => {
    const key = paramKey("track-7", "fx:reverbOut");
    expect(splitParamKey(key)).toEqual({ trackId: "track-7", paramId: "fx:reverbOut" });
    expect(splitParamKey("no-separator")).toBeNull();
    expect(splitParamKey("\u0000leading")).toBeNull();
  });

  test("custom parameter definitions carry natural ranges", () => {
    const cutoff = customParamDef("instrument:cutoff", "Cutoff", "instrument", 0, 1, 0.8, "Hz");
    expect(cutoff.defaultValue).toBe(0.8);
    expect(clampValue(cutoff, -1)).toBe(0);
  });
});

describe("automation model — snapping and loops", () => {
  test("snaps to the grid and keeps whole ticks when the grid is off", () => {
    expect(snapAutoTick(1935, 120)).toBe(1920);
    expect(snapAutoTick(1935, 0)).toBe(1935);
    expect(snapAutoTick(-30, 120)).toBe(0);
  });

  test("wraps playback positions inside a loop deterministically", () => {
    expect(wrapLoopTick(1935, 0, 3840)).toBe(1935);
    expect(wrapLoopTick(3841, 0, 3840)).toBe(1);
    expect(wrapLoopTick(7680, 0, 3840)).toBe(0);
    expect(wrapLoopTick(100, 960, 480)).toBe(100); // invalid loop: unchanged
  });

  test("the loop boundary itself resolves to the loop start on wrap", () => {
    expect(wrapLoopTick(3840, 0, 3840)).toBe(0);
  });
});
