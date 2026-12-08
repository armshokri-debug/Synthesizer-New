import { describe, expect, test } from "bun:test";
import {
  applyAutomationWindow, automationWindowAnchor, cancelAutomationWindow,
  planAutomationWindow, type AutomationParamLike
} from "../src/studio/automation/param-scheduler";
import { mixerParamDefs, type AutomationPoint } from "../src/studio/automation/model";

const volume = mixerParamDefs()[0];
const pan = mixerParamDefs()[1];

const linear: AutomationPoint[] = [
  { tick: 0, value: 0.2, curve: "linear" },
  { tick: 960, value: 0.8, curve: "linear" },
  { tick: 1920, value: 0.4, curve: "linear" }
];

describe("automation renderer scheduling — planning", () => {
  test("the window opens with the held value and ramps exactly between lane points", () => {
    const ops = planAutomationWindow(linear, volume,
      { startTick: 480, endTick: 1440, startAudio: 1, secPerTick: 1 / 480 });
    // Points inside the window: 960 only; 0 is the opening hold, 1920 is outside.
    expect(ops.map(op => op.kind)).toEqual(["set", "ramp", "set"]);
    const [anchor, ramp, hold] = ops;
    expect(anchor.kind).toBe("set");
    if (anchor.kind !== "set") return;
    // The opening anchor carries the mid-segment value at tick 480, so the
    // ramp into 960 continues the lane's interpolation exactly.
    expect(anchor.time).toBe(1);
    expect(anchor.value).toBeCloseTo(0.2 + (0.8 - 0.2) * (479.999999 / 960), 9);
    expect(ramp.kind).toBe("ramp");
    if (ramp.kind !== "ramp") return;
    expect(ramp.time).toBeCloseTo(1 + (960 - 480) / 480, 10);
    expect(ramp.value).toBe(0.8);
    expect(hold.kind).toBe("set");
    if (hold.kind !== "set") return;
    expect(hold.time).toBeCloseTo(1 + (1440 - 480) / 480, 10);
    expect(hold.value).toBe(0.8);
  });

  test("in-window linear pairs anchor at the previous point's own time", () => {
    const ops = planAutomationWindow(linear, volume,
      { startTick: 0, endTick: 2400, startAudio: 2, secPerTick: 1 / 480 });
    // 960 follows 0 inside the window: set(0.2 @ tick 0) then ramp to 0.8;
    // 1920 follows 960: set(0.8 @ tick 960) then ramp to 0.4; trailing hold.
    expect(ops.map(op => op.kind)).toEqual(["set", "ramp", "set", "ramp", "set"]);
    if (ops[0].kind !== "set" || ops[1].kind !== "ramp" || ops[2].kind !== "set" || ops[3].kind !== "ramp") return;
    expect(ops[0]).toEqual({ kind: "set", time: 2, value: 0.2 });
    expect(ops[1].time).toBeCloseTo(2 + 960 / 480, 10);
    expect(ops[1].value).toBe(0.8);
    expect(ops[2].time).toBeCloseTo(2 + 960 / 480, 10);
    expect(ops[2].value).toBe(0.8);
    expect(ops[3].time).toBeCloseTo(2 + 1920 / 480, 10);
    expect(ops[3].value).toBe(0.4);
  });

  test("stepped segments hold their value and jump at the next point", () => {
    const points: AutomationPoint[] = [
      { tick: 0, value: 0.3, curve: "linear" },
      { tick: 480, value: 0.9, curve: "stepped" },
      { tick: 1440, value: 0.1, curve: "linear" }
    ];
    const ops = planAutomationWindow(points, volume,
      { startTick: 240, endTick: 1920, startAudio: 0, secPerTick: 1 / 480 });
    // The opening anchor (previous point 0 is linear), a ramp 0.3 -> 0.9 into
    // tick 480, then the stepped 480 holds until 1440, which applies as a set
    // (jump, no ramp), then holds to the window end.
    expect(ops.map(op => op.kind)).toEqual(["set", "ramp", "set", "set"]);
    if (ops[1].kind !== "ramp" || ops[2].kind !== "set" || ops[3].kind !== "set") return;
    expect(ops[1].value).toBe(0.9);
    expect(ops[1].time).toBeCloseTo((480 - 240) / 480, 10);
    expect(ops[2].value).toBe(0.1);
    expect(ops[2].time).toBeCloseTo((1440 - 240) / 480, 10);
    expect(ops[3].value).toBe(0.1);
    expect(ops[3].time).toBeCloseTo((1920 - 240) / 480, 10);
  });

  test("a stepped point inside the window jumps without a ramp", () => {
    const points: AutomationPoint[] = [
      { tick: 0, value: 0.5, curve: "linear" },
      { tick: 480, value: 0.7, curve: "stepped" },
      { tick: 960, value: 0.9, curve: "linear" }
    ];
    const ops = planAutomationWindow(points, volume,
      { startTick: 0, endTick: 1440, startAudio: 0, secPerTick: 1 / 480 });
    const kinds = ops.map(op => op.kind);
    // Opening anchor at tick 0; 0->480 ramps (tick 0 is linear); 480 is
    // stepped so 960 applies as a set (jump, no ramp); trailing hold.
    expect(kinds).toEqual(["set", "ramp", "set", "set"]);
    if (ops[1].kind !== "ramp" || ops[2].kind !== "set") return;
    expect(ops[1].time).toBeCloseTo(480 / 480, 10);
    expect(ops[1].value).toBe(0.7);
    expect(ops[2].time).toBeCloseTo(960 / 480, 10);
    expect(ops[2].value).toBe(0.9);
  });

  test("empty lanes plan nothing and invalid windows are rejected", () => {
    expect(planAutomationWindow([], volume, { startTick: 0, endTick: 480, startAudio: 0, secPerTick: 1 })).toEqual([]);
    expect(planAutomationWindow(linear, volume, { startTick: 480, endTick: 480, startAudio: 0, secPerTick: 1 })).toEqual([]);
    expect(planAutomationWindow(linear, volume, { startTick: 480, endTick: 0, startAudio: 0, secPerTick: 1 })).toEqual([]);
  });

  test("the window anchor is the lane value just before the window start", () => {
    expect(automationWindowAnchor(linear, volume, { startTick: 480, endTick: 960, startAudio: 0, secPerTick: 1 }))
      .toBeCloseTo(0.2 + (0.8 - 0.2) * (479.999999 / 960), 6);
    expect(automationWindowAnchor(linear, volume, { startTick: 0, endTick: 480, startAudio: 0, secPerTick: 1 })).toBe(0.2);
  });
});

interface RecordedParamEvent { kind: "set" | "ramp" | "cancel"; time: number; value: number }

function recordingParam(): { param: AutomationParamLike; events: RecordedParamEvent[] } {
  const events: RecordedParamEvent[] = [];
  const param: AutomationParamLike = {
    setValueAtTime(value, time) { events.push({ kind: "set", time, value }); return param; },
    linearRampToValueAtTime(value, time) { events.push({ kind: "ramp", time, value }); return param; },
    cancelScheduledValues(time) { events.push({ kind: "cancel", time, value: 0 }); return param; }
  };
  return { param, events };
}

describe("automation renderer scheduling — application", () => {
  test("apply cancels from the window start, anchors the hold and submits ops in order", () => {
    const { param, events } = recordingParam();
    applyAutomationWindow(param, linear, volume,
      { startTick: 480, endTick: 1440, startAudio: 1, secPerTick: 1 / 480 });
    expect(events[0]).toEqual({ kind: "cancel", time: 1, value: 0 });
    expect(events[1].kind).toBe("set");
    if (events[1].kind !== "set") return;
    expect(events[1].time).toBe(1);
    expect(events[1].value).toBeCloseTo(0.2 + (0.8 - 0.2) * (479.999999 / 960), 9);
    const ramp = events.filter(event => event.kind === "ramp");
    expect(ramp.length).toBe(1);
    expect(ramp[0].time).toBeCloseTo(1 + (960 - 480) / 480, 10);
    expect(ramp[0].value).toBe(0.8);
    // Times are non-decreasing across the submitted event list.
    let lastTime = -Infinity;
    for (const event of events) {
      expect(event.time >= lastTime - 1e-9).toBe(true);
      lastTime = event.time;
    }
  });

  test("cancel hands the param back to the static control value", () => {
    const { param, events } = recordingParam();
    cancelAutomationWindow(param, 0.64, 5);
    expect(events).toEqual([
      { kind: "cancel", time: 5, value: 0 },
      { kind: "set", time: 5, value: 0.64 }
    ]);
  });

  test("pan lanes schedule on the pan timeline with natural values", () => {
    const { param, events } = recordingParam();
    const points: AutomationPoint[] = [
      { tick: 0, value: -1, curve: "linear" },
      { tick: 1920, value: 1, curve: "linear" }
    ];
    applyAutomationWindow(param, points, pan, { startTick: 0, endTick: 1920, startAudio: 0, secPerTick: 1 / 480 });
    const ramp = events.filter(event => event.kind === "ramp");
    expect(ramp.length).toBe(1);
    expect(ramp[0].value).toBe(1);
  });
});
