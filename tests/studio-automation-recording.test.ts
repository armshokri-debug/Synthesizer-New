import { describe, expect, test } from "bun:test";
import { AutomationRecorder, foldRecordedSpan, resolveOwnership, type RecordedSpan } from "../src/studio/automation/recording";
import { customParamDef, mixerParamDefs } from "../src/studio/automation/model";

const volume = mixerParamDefs()[0];
const cutoff = customParamDef("instrument:cutoff", "Cutoff", "instrument", 0, 1, 0.8, "Hz");

function recordedTicks(span: RecordedSpan): number[] {
  return span.points.map(point => point.tick);
}

describe("automation recorder — modes and gating", () => {
  test("read mode never writes and never queues", () => {
    const recorder = new AutomationRecorder();
    recorder.setMode("read");
    recorder.beginTouch("t1", "volume", volume, 480, 0.4);
    const span = recorder.moveTouch("t1", "volume", 960, 0.7);
    expect(span.points.length).toBe(0);
    expect(recorder.writes("t1", "volume")).toBe(false);
    recorder.endTouch("t1", "volume", 1200, 0.9);
    expect(recorder.drainCompleted().length).toBe(0);
    expect(recorder.modeNow()).toBe("read");
  });

  test("touch mode writes exactly the gesture window, then queues with readAgain", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    recorder.setMode("touch");
    recorder.beginTouch("t1", "volume", volume, 480, 0.4);
    recorder.moveTouch("t1", "volume", 600, 0.5);
    recorder.moveTouch("t1", "volume", 720, 0.8);
    const mid = recorder.moveTouch("t1", "volume", 840, 0.6);
    expect(recordedTicks(mid)).toEqual([480, 600, 720, 840]);
    expect(recorder.writes("t1", "volume")).toBe(true);
    const ended = recorder.endTouch("t1", "volume", 960, 0.3);
    expect(recordedTicks(ended)).toEqual([480, 600, 720, 840, 960]);
    expect(ended.readAgain).toBe(true);
    expect(ended.latchValue).toBeNull();
    expect(recorder.writes("t1", "volume")).toBe(false);
    expect(recorder.heldScope()).toBeNull();
    // The finished span is in the commit queue exactly once.
    const drained = recorder.drainCompleted();
    expect(drained.length).toBe(1);
    expect(drained[0].trackId).toBe("t1");
    expect(recordedTicks(drained[0])).toEqual([480, 600, 720, 840, 960]);
    expect(recorder.drainCompleted().length).toBe(0);
  });

  test("latch mode keeps carrying the release value until transport stop", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    recorder.setMode("latch");
    recorder.beginTouch("t1", "volume", volume, 480, 0.4);
    recorder.moveTouch("t1", "volume", 600, 0.7);
    const ended = recorder.endTouch("t1", "volume", 720, 0.9);
    expect(ended.readAgain).toBe(false);
    expect(ended.latchValue).toBeCloseTo(0.9, 10);
    expect(recorder.writes("t1", "volume")).toBe(true);
    const carry = recorder.latchTick("t1", "volume", 1440);
    expect(recordedTicks(carry)).toEqual([480, 600, 720, 1440]);
    expect(carry.points[carry.points.length - 1].value).toBeCloseTo(0.9, 10);
    // Nothing is queued while latching continues.
    expect(recorder.drainCompleted().length).toBe(0);
    // Transport stop flushes the whole carry safely.
    recorder.release();
    expect(recorder.writes("t1", "volume")).toBe(false);
    expect(recorder.heldScope()).toBeNull();
    const drained = recorder.drainCompleted();
    expect(drained.length).toBe(1);
    expect(recordedTicks(drained[0])).toEqual([480, 600, 720, 1440]);
    expect(drained[0].readAgain).toBe(true);
  });

  test("a mode change mid-gesture flushes pending writes safely", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    recorder.setMode("touch");
    recorder.beginTouch("t1", "volume", volume, 0, 0.5);
    recorder.moveTouch("t1", "volume", 240, 0.6);
    recorder.setMode("latch");
    expect(recorder.heldScope()).toBeNull();
    const drained = recorder.drainCompleted();
    expect(drained.length).toBe(1);
    expect(recordedTicks(drained[0])).toEqual([0, 240]);
    expect(drained[0].readAgain).toBe(true);
  });
});

describe("automation recorder — track-scoped ownership", () => {
  test("the last touched scope owns the write; a different track never conflicts", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    recorder.setMode("touch");
    recorder.beginTouch("t1", "volume", volume, 0, 0.5);
    expect(recorder.writes("t2", "volume")).toBe(false);
    // Touching the same parameter on another track supersedes the held scope.
    recorder.beginTouch("t2", "volume", volume, 240, 0.2);
    expect(recorder.heldScope()).toEqual({ trackId: "t2", paramId: "volume" });
    expect(recorder.writes("t1", "volume")).toBe(false);
    expect(recorder.writes("t2", "volume")).toBe(true);
    const stale = recorder.moveTouch("t1", "volume", 960, 0.9);
    expect(stale.points.length).toBe(0);
    const fresh = recorder.moveTouch("t2", "volume", 960, 0.5);
    expect(recordedTicks(fresh)).toEqual([240, 960]);
    // The superseded scope's pending points were queued for a safe commit.
    const drained = recorder.drainCompleted();
    expect(drained.length).toBe(1);
    expect(drained[0].trackId).toBe("t1");
    expect(recordedTicks(drained[0])).toEqual([0]);
  });

  test("ownership policy is a pure deterministic function of scopes", () => {
    expect(resolveOwnership("read", null, { trackId: "t1", paramId: "volume" }).owner).toBeNull();
    expect(resolveOwnership("touch", null, { trackId: "t1", paramId: "volume" }).owner).toEqual({ trackId: "t1", paramId: "volume" });
    expect(resolveOwnership("touch", { trackId: "t1", paramId: "volume" }, { trackId: "t1", paramId: "volume" }).supersede).toBeNull();
    const result = resolveOwnership("touch", { trackId: "t1", paramId: "volume" }, { trackId: "t2", paramId: "volume" });
    expect(result.owner).toEqual({ trackId: "t2", paramId: "volume" });
    expect(result.supersede).toEqual({ trackId: "t1", paramId: "volume" });
  });

  test("ending a gesture for a scope that is not held is a no-op", () => {
    const recorder = new AutomationRecorder();
    recorder.setMode("touch");
    recorder.beginTouch("t1", "volume", volume, 0, 0.5);
    const stray = recorder.endTouch("t2", "volume", 480, 0.2);
    expect(stray.points.length).toBe(0);
    expect(recorder.heldScope()).toEqual({ trackId: "t1", paramId: "volume" });
    expect(recorder.drainCompleted().length).toBe(0);
  });
});

describe("automation recorder — loop boundaries", () => {
  test("wrapped transport ticks record with monotonically increasing absolute ticks", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    recorder.setMode("latch");
    recorder.setLoopWindow(0, 3840);
    recorder.beginTouch("t1", "volume", volume, 3600, 0.4);
    recorder.moveTouch("t1", "volume", 3700, 0.6);
    recorder.endTouch("t1", "volume", 3800, 0.8);
    // Playback wraps: pass 2 starts at tick 10 (absolute 3850).
    recorder.latchTick("t1", "volume", 10);
    recorder.latchTick("t1", "volume", 500);
    recorder.release();
    const drained = recorder.drainCompleted();
    expect(drained.length).toBe(1);
    const ticks = recordedTicks(drained[0]);
    expect(ticks).toEqual([3600, 3700, 3800, 3850, 4340]);
    expect(ticks.every((tick, index) => index === 0 || tick > ticks[index - 1])).toBe(true);
  });

  test("multiple wraps accumulate one cycle offset per wrap", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 1, valueEpsilon: 0 });
    recorder.setMode("touch");
    recorder.setLoopWindow(0, 480);
    recorder.beginTouch("t1", "volume", volume, 400, 0.5);
    recorder.moveTouch("t1", "volume", 100, 0.6); // wrapped once -> 580
    recorder.moveTouch("t1", "volume", 50, 0.7);  // wrapped twice -> 1010
    recorder.release();
    const drained = recorder.drainCompleted();
    expect(recordedTicks(drained[0])).toEqual([400, 580, 1010]);
  });
});

describe("automation recorder — thinning and memory bounds", () => {
  test("records sparsely: no points within the tick spacing or below the value epsilon", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 120, valueEpsilon: 0.05 });
    recorder.setMode("touch");
    recorder.beginTouch("t1", "volume", volume, 0, 0.5);
    recorder.moveTouch("t1", "volume", 60, 0.52);
    recorder.moveTouch("t1", "volume", 100, 0.53);
    recorder.moveTouch("t1", "volume", 240, 0.53);
    recorder.moveTouch("t1", "volume", 360, 0.6);
    const span = recorder.moveTouch("t1", "volume", 480, 0.6);
    expect(recordedTicks(span)).toEqual([0, 240, 360, 480]);
  });

  test("long gestures and latch carries stay under the hard point bound", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 1, valueEpsilon: 0, maxPoints: 64 });
    recorder.setMode("latch");
    recorder.beginTouch("t1", "volume", volume, 0, 0.5);
    recorder.endTouch("t1", "volume", 10, 0.5);
    for (let tick = 11; tick <= 4000; tick++) {
      recorder.latchTick("t1", "volume", tick);
    }
    recorder.release();
    const drained = recorder.drainCompleted();
    expect(drained.length).toBe(1);
    expect(drained[0].points.length).toBeLessThanOrEqual(64);
    const ticks = recordedTicks(drained[0]);
    expect(ticks[0]).toBe(0);
    expect(ticks.every((tick, index) => index === 0 || tick > ticks[index - 1])).toBe(true);
  });

  test("values clamp into the parameter range during capture", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 1, valueEpsilon: 0 });
    recorder.setMode("touch");
    recorder.beginTouch("t1", "volume", volume, 0, 2);
    const span = recorder.moveTouch("t1", "volume", 10, -3);
    expect(span.points.map(point => point.value)).toEqual([1, 0]);
  });

  test("pendingCount reflects the queue and any live gesture", () => {
    const recorder = new AutomationRecorder({ minTickSpacing: 10, valueEpsilon: 0.001 });
    recorder.setMode("touch");
    recorder.beginTouch("t1", "volume", volume, 0, 0.5);
    expect(recorder.pendingCount()).toBe(1);
    recorder.endTouch("t1", "volume", 240, 0.6);
    expect(recorder.pendingCount()).toBe(1);
    recorder.drainCompleted();
    expect(recorder.pendingCount()).toBe(0);
  });
});

test("multiple accepted input values at the same tick retain only the latest",()=>{
  const recorder=new AutomationRecorder({minTickSpacing:1,valueEpsilon:0});
  recorder.setMode("touch");
  recorder.beginTouch("t","volume",volume,240,.2);
  recorder.moveTouch("t","volume",240,.6);
  recorder.endTouch("t","volume",240,.9);
  const spans=recorder.drainCompleted();
  expect(spans.length).toBe(1);
  expect(spans[0].points).toEqual([{tick:240,value:.9,curve:"linear"}]);
});

test("a loop take folds its chronological writes into two bounded arrangement windows",()=>{
  const recorder=new AutomationRecorder({minTickSpacing:1,valueEpsilon:0});
  recorder.setMode("touch");recorder.setLoopWindow(1920,3840);
  recorder.beginTouch("t","volume",volume,3700,.4);
  recorder.moveTouch("t","volume",3800,.6);
  recorder.moveTouch("t","volume",1930,.8);
  recorder.endTouch("t","volume",2420,.9);
  const span=recorder.drainCompleted()[0];
  expect(span.loopWindow).toEqual({start:1920,end:3840,wraps:1});
  const windows=foldRecordedSpan(span);
  expect(windows.map(p=>p.map(x=>x.tick))).toEqual([[3700,3800,3839],[1920,1930,2420]]);
  expect(windows[1][0].value).toBeCloseTo(.76,10);
  expect(windows[1].at(-1)!.value).toBe(.9);
});
test("long loop captures fold only the last complete pass and latest partial pass",()=>{
  const recorder=new AutomationRecorder({minTickSpacing:1,valueEpsilon:0});
  recorder.setMode("latch");recorder.setLoopWindow(0,480);
  recorder.beginTouch("t","volume",volume,400,.4);
  recorder.endTouch("t","volume",450,.5);
  for(let pass=0;pass<50;pass++){recorder.latchTick("t","volume",10);recorder.latchTick("t","volume",460);}
  recorder.latchTick("t","volume",20);recorder.release();
  const windows=foldRecordedSpan(recorder.drainCompleted()[0]);
  expect(windows.length).toBe(2);
  expect(windows[0][0].tick).toBe(0);
  expect(windows[0].at(-1)!.tick).toBe(479);
  expect(windows[1].at(-1)!.tick).toBe(20);
});
test("changing loop bounds seals old coordinates and continues a held latch",()=>{
  const recorder=new AutomationRecorder({minTickSpacing:1,valueEpsilon:0});
  recorder.setMode("latch");recorder.setLoopWindow(0,480);
  recorder.beginTouch("t","volume",volume,400,.4);
  recorder.endTouch("t","volume",450,.5);
  recorder.latchTick("t","volume",10);
  recorder.setLoopWindow(480,960);
  recorder.latchTick("t","volume",600);recorder.release();
  const spans=recorder.drainCompleted();
  expect(spans.length).toBe(2);
  expect(spans[0].loopWindow).toEqual({start:0,end:480,wraps:1});
  expect(foldRecordedSpan(spans[1])).toEqual([[{tick:600,value:.5,curve:"linear"}]]);
});
