import { describe, expect, test } from "bun:test";
import { AutomationRecorder, resolveOwnership, type RecordedSpan } from "../src/studio/automation/recording";
import { customParamDef, mixerParamDefs } from "../src/studio/automation/model";

const volume = mixerParamDefs()[0];
const cutoff = customParamDef("instrument:cutoff", "Cutoff", "instrument", 0, 1, 0.8, "Hz");

function touchParams(recorder: AutomationRecorder): void {
  recorder.setMode("touch");
}

function recordedTicks(span: RecordedSpan): number[] {
  return span.points.map(point => point.tick);
}

describe("automation recorder — modes and gating", () => {
  test("read mode never writes", () => {
    const recorder = new AutomationRecorder();
    recorder.setMode("read");
    recorder.beginTouch("volume", volume, 480, 0.4);
    const span = recorder.moveTouch("volume", 960, 0.7);
    expect(span.points.length).toBe(0);
    expect(recorder.writes("volume")).toBe(false);
    const ended = recorder.endTouch("volume", 1200, 0.9);
    expect(ended.points.length).toBe(0);
    expect(recorder.modeNow()).toBe("read");
  });

  test("touch mode writes exactly the gesture window and returns to read", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    touchParams(recorder);
    recorder.beginTouch("volume", volume, 480, 0.4);
    recorder.moveTouch("volume", 600, 0.5);
    recorder.moveTouch("volume", 720, 0.8);
    const mid = recorder.moveTouch("volume", 840, 0.6);
    expect(recordedTicks(mid)).toEqual([480, 600, 720, 840]);
    expect(recorder.writes("volume")).toBe(true);
    const ended = recorder.endTouch("volume", 960, 0.3);
    expect(recordedTicks(ended)).toEqual([480, 600, 720, 840, 960]);
    expect(ended.readAgain).toBe(true);
    expect(ended.latchValue).toBeNull();
    expect(recorder.writes("volume")).toBe(false);
    expect(recorder.heldParamId()).toBeNull();
  });

  test("latch mode keeps carrying the release value until transport stop", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    recorder.setMode("latch");
    recorder.beginTouch("volume", volume, 480, 0.4);
    recorder.moveTouch("volume", 600, 0.7);
    const ended = recorder.endTouch("volume", 720, 0.9);
    expect(ended.readAgain).toBe(false);
    expect(ended.latchValue).toBeCloseTo(0.9, 10);
    expect(recorder.writes("volume")).toBe(true);
    const carry = recorder.latchTick("volume", 1440);
    expect(recordedTicks(carry)).toEqual([480, 600, 720, 1440]);
    expect(carry.points[carry.points.length - 1].value).toBeCloseTo(0.9, 10);
    // Transport stop releases everything.
    recorder.setMode("read");
    expect(recorder.writes("volume")).toBe(false);
    expect(recorder.heldParamId()).toBeNull();
  });

  test("switching modes releases the held parameter deterministically", () => {
    const recorder = new AutomationRecorder();
    touchParams(recorder);
    recorder.beginTouch("volume", volume, 0, 0.5);
    expect(recorder.heldParamId()).toBe("volume");
    recorder.setMode("latch");
    expect(recorder.heldParamId()).toBeNull();
    recorder.beginTouch("instrument:cutoff", cutoff, 0, 0.3);
    expect(recorder.heldParamId()).toBe("instrument:cutoff");
  });
});

describe("automation recorder — ownership and conflicts", () => {
  test("the last touched parameter owns the write", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    touchParams(recorder);
    recorder.beginTouch("volume", volume, 0, 0.5);
    recorder.beginTouch("instrument:cutoff", cutoff, 240, 0.2);
    expect(recorder.heldParamId()).toBe("instrument:cutoff");
    expect(recorder.writes("volume")).toBe(false);
    expect(recorder.writes("instrument:cutoff")).toBe(true);
    const stale = recorder.moveTouch("volume", 960, 0.9);
    expect(stale.points.length).toBe(0);
    const fresh = recorder.moveTouch("instrument:cutoff", 960, 0.5);
    expect(recordedTicks(fresh)).toEqual([240, 960]);
  });

  test("ownership policy is a pure deterministic function", () => {
    expect(resolveOwnership("read", null, "volume")).toEqual({ owner: null, supersede: null });
    expect(resolveOwnership("touch", null, "volume")).toEqual({ owner: "volume", supersede: null });
    expect(resolveOwnership("touch", "volume", "volume")).toEqual({ owner: "volume", supersede: null });
    expect(resolveOwnership("touch", "volume", "pan")).toEqual({ owner: "pan", supersede: "volume" });
  });

  test("ending an untouching gesture is a no-op for the held parameter", () => {
    const recorder = new AutomationRecorder();
    touchParams(recorder);
    recorder.beginTouch("volume", volume, 0, 0.5);
    const stray = recorder.endTouch("instrument:cutoff", 480, 0.2);
    expect(stray.points.length).toBe(0);
    expect(recorder.heldParamId()).toBe("volume");
  });
});

describe("automation recorder — thinning and memory bounds", () => {
  test("records sparsely: no points within the tick spacing or below the value epsilon", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 120, valueEpsilon: 0.05 });
    touchParams(recorder);
    recorder.beginTouch("volume", volume, 0, 0.5);
    recorder.moveTouch("volume", 60, 0.52);
    recorder.moveTouch("volume", 100, 0.53);
    recorder.moveTouch("volume", 240, 0.53);
    recorder.moveTouch("volume", 360, 0.6);
    const span = recorder.moveTouch("volume", 480, 0.6);
    expect(recordedTicks(span)).toEqual([0, 240, 360, 480]);
  });

  test("a long gesture stays under the hard point bound", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 1, valueEpsilon: 0, maxPoints: 64 });
    touchParams(recorder);
    recorder.beginTouch("volume", volume, 0, 0.5);
    for (let tick = 1; tick <= 4000; tick++) {
      recorder.moveTouch("volume", tick, (tick % 20) / 20);
    }
    const span = recorder.endTouch("volume", 4001, 0.5);
    expect(span.points.length).toBeLessThanOrEqual(64);
    expect(recordedTicks(span)[0]).toBe(0);
    const ticks = recordedTicks(span);
    expect(ticks.every((tick, index) => index === 0 || tick > ticks[index - 1])).toBe(true);
  });

  test("values clamp into the parameter range during capture", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 1, valueEpsilon: 0 });
    touchParams(recorder);
    recorder.beginTouch("volume", volume, 0, 2);
    const span = recorder.moveTouch("volume", 10, -3);
    expect(span.points.map(point => point.value)).toEqual([1, 0]);
  });
});
