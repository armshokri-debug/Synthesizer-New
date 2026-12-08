import { describe, expect, test } from "bun:test";
import { AutomationEditor } from "../src/studio/automation/lane-editor";
import { mixerParamDefs, type AutomationPoint } from "../src/studio/automation/model";

const volume = mixerParamDefs()[0];
const pan = mixerParamDefs()[1];

function editorWith(totalTicks = 1920 * 8): AutomationEditor {
  return new AutomationEditor({
    totalTicks: () => totalTicks,
    def: (paramId: string) => (paramId === "volume" ? volume : pan)
  });
}

describe("automation editor — points and boundaries", () => {
  test("adding a point snaps to the grid, clamps to the range and replaces same-tick writes", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 1935, 0.4);
    const lane = editor.lanePoints("t1", "volume");
    expect(lane.map(point => point.tick)).toEqual([1920]);
    expect(lane[0].value).toBeCloseTo(0.4, 10);
    editor.addPoint("t1", "volume", 1920, 2);
    expect(editor.lanePoints("t1", "volume").length).toBe(1);
    expect(editor.lanePoints("t1", "volume")[0].value).toBe(1);
  });

  test("points beyond the arrangement end clamp to the last tick", () => {
    const editor = editorWith(1920);
    editor.addPoint("t1", "volume", 5000, 0.5);
    expect(editor.lanePoints("t1", "volume")[0].tick).toBe(1920);
  });

  test("moving points clamps to the timeline and the parameter range", () => {
    const editor = editorWith(1920);
    editor.addPoint("t1", "pan", 480, 0.2);
    editor.movePoints("t1", "pan", [{ tick: 480, deltaTick: 960, deltaValue: 2 }]);
    const lane = editor.lanePoints("t1", "pan");
    expect(lane.map(point => point.tick)).toEqual([1440]);
    expect(lane[0].value).toBe(1);
  });

  test("moving two points onto the same tick collapses to the last write", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.2);
    editor.addPoint("t1", "volume", 240, 0.6);
    editor.movePoints("t1", "volume", [
      { tick: 0, deltaTick: 240, deltaValue: 0 },
      { tick: 240, deltaTick: 0, deltaValue: 0 }
    ]);
    const lane = editor.lanePoints("t1", "volume");
    expect(lane.map(point => point.tick)).toEqual([240]);
    expect(lane[0].value).toBe(0.6);
  });
});

describe("automation editor — undo/redo atomicity", () => {
  test("add, move, delete and curve edits are single atomic steps", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.3);
    editor.addPoint("t1", "volume", 480, 0.7);
    editor.setCurve("t1", "volume", 0, "stepped");
    expect(editor.lanePoints("t1", "volume")[0].curve).toBe("stepped");
    editor.undo();
    expect(editor.lanePoints("t1", "volume")[0].curve).toBe("linear");
    editor.undo();
    expect(editor.lanePoints("t1", "volume").length).toBe(1);
    editor.undo();
    expect(editor.lanePoints("t1", "volume").length).toBe(0);
    expect(editor.canUndo()).toBe(false);
    editor.redo();
    expect(editor.lanePoints("t1", "volume").length).toBe(1);
    editor.redo();
    editor.redo();
    expect(editor.lanePoints("t1", "volume")[0].curve).toBe("stepped");
    expect(editor.canRedo()).toBe(false);
  });

  test("any new edit invalidates redo", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.3);
    editor.undo();
    expect(editor.canRedo()).toBe(true);
    editor.addPoint("t1", "volume", 480, 0.5);
    expect(editor.canRedo()).toBe(false);
  });

  test("multi-point edits commit as one history entry", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.3);
    editor.addPoint("t1", "volume", 480, 0.5);
    editor.addPoint("t1", "volume", 960, 0.7);
    const before = editor.historySize();
    editor.selectPoint("t1", "volume", 0);
    editor.selectPoint("t1", "volume", 480, true);
    const ticks = editor.selectedTicks("t1", "volume");
    expect(ticks.length).toBe(2);
    editor.deletePoints("t1", "volume", ticks);
    expect(editor.historySize()).toBe(before + 1);
    expect(editor.lanePoints("t1", "volume").length).toBe(1);
    editor.undo();
    expect(editor.selectedTicks("t1", "volume").length).toBe(2);
    expect(editor.lanePoints("t1", "volume").length).toBe(3);
  });

  test("clearing a lane is undoable", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.3);
    editor.clearLane("t1", "volume");
    expect(editor.lanePoints("t1", "volume").length).toBe(0);
    editor.undo();
    expect(editor.lanePoints("t1", "volume").length).toBe(1);
  });
});

describe("automation editor — clipboard and selection", () => {
  test("copy, paste and cross-parameter paste preserve relative offsets", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.3);
    editor.addPoint("t1", "volume", 240, 0.6);
    editor.selectPoint("t1", "volume", 0);
    editor.selectPoint("t1", "volume", 240, true);
    editor.copyPoints("t1", "volume", editor.selectedTicks("t1", "volume"));
    editor.pastePoints("t1", "volume", 960);
    const lane = editor.lanePoints("t1", "volume").map(point => point.tick).sort((a, b) => a - b);
    expect(lane).toEqual([0, 240, 960, 1200]);
    editor.pastePoints("t1", "pan", 480);
    expect(editor.lanePoints("t1", "pan").map(point => point.tick)).toEqual([480, 720]);
    editor.undo(); // undo the pan paste only
    expect(editor.lanePoints("t1", "pan").length).toBe(0);
  });

  test("cut removes the copied points", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.3);
    editor.addPoint("t1", "volume", 480, 0.6);
    editor.cutPoints("t1", "volume", [0]);
    expect(editor.lanePoints("t1", "volume").map(point => point.tick)).toEqual([480]);
    editor.pastePoints("t1", "volume", 960);
    expect(editor.lanePoints("t1", "volume").map(point => point.tick).sort((a, b) => a - b)).toEqual([480, 960]);
  });
});

describe("automation editor — memory budget and scale", () => {
  test("history is bounded by entries and by retained bytes", () => {
    const editor = editorWith();
    const many: AutomationPoint[] = [];
    for (let i = 0; i < 4096; i++) {
      many.push({ tick: i * 3, value: (i % 16) / 16, curve: "linear" });
    }
    for (let step = 0; step < 80; step++) {
      editor.setLane(`t${step % 100}`, "volume", many.map(point => ({ ...point, value: point.value + step * 0.001 })));
    }
    expect(editor.historySize()).toBeLessThanOrEqual(64);
    expect(editor.retainedBytes()).toBeLessThanOrEqual(1024 * 1024 + 4096 * 64);
  });

  test("one hundred tracks with two lanes each stay independent", () => {
    const editor = editorWith();
    for (let track = 0; track < 100; track++) {
      editor.addPoint(`track-${track}`, "volume", 480, 0.5);
      editor.addPoint(`track-${track}`, "pan", 960, -0.5);
    }
    expect(editor.allLaneKeys().length).toBe(200);
    expect(editor.lanePoints("track-37", "volume").length).toBe(1);
    expect(editor.lanePoints("track-37", "pan")[0].value).toBe(-0.5);
    editor.addPoint("track-37", "volume", 960, 0.9);
    expect(editor.lanePoints("track-37", "volume").length).toBe(2);
    expect(editor.lanePoints("track-36", "volume").length).toBe(1);
  });

  test("lanes are capped at 4096 normalized points", () => {
    const editor = editorWith(1920 * 512);
    const many: AutomationPoint[] = [];
    for (let i = 0; i < 5000; i++) {
      many.push({ tick: i * 2, value: (i % 8) / 8, curve: "linear" });
    }
    editor.setLane("t1", "volume", many);
    expect(editor.lanePoints("t1", "volume").length).toBeLessThanOrEqual(4096);
  });
});

describe("automation editor — integrity (phase 4 regressions)", () => {
  test("mergePoints preserves existing automation outside the recorded span", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.2);
    editor.addPoint("t1", "volume", 480, 0.4);
    editor.addPoint("t1", "volume", 2400, 0.9);
    const accepted = editor.mergePoints("t1", "volume", [
      { tick: 960, value: 0.6, curve: "linear" },
      { tick: 1440, value: 0.7, curve: "stepped" }
    ]);
    expect(accepted).toBe(true);
    const lane = editor.lanePoints("t1", "volume");
    expect(lane.map(point => point.tick)).toEqual([0, 480, 960, 1440, 2400]);
    // Outside points are verbatim; inside the window only the recorded values.
    expect(lane[0]).toEqual({ tick: 0, value: 0.2, curve: "linear" });
    expect(lane[1]).toEqual({ tick: 480, value: 0.4, curve: "linear" });
    expect(lane[2]).toEqual({ tick: 960, value: 0.6, curve: "linear" });
    expect(lane[3]).toEqual({ tick: 1440, value: 0.7, curve: "stepped" });
    expect(lane[4]).toEqual({ tick: 2400, value: 0.9, curve: "linear" });
    // One atomic step: undo removes exactly the recorded span, restoring the rest.
    editor.undo();
    expect(editor.lanePoints("t1", "volume").length).toBe(3);
  });

  test("mergePoints replaces existing points inside the recorded window", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 480, 0.4);
    editor.addPoint("t1", "volume", 960, 0.5);
    editor.mergePoints("t1", "volume", [
      { tick: 480, value: 0.55, curve: "linear" },
      { tick: 960, value: 0.75, curve: "linear" }
    ]);
    const lane = editor.lanePoints("t1", "volume");
    expect(lane.length).toBe(2);
    expect(lane[0].value).toBeCloseTo(0.55, 10);
    expect(lane[1].value).toBeCloseTo(0.75, 10);
  });

  test("published lanes are frozen and cannot be mutated in place", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 480, 0.5);
    const lane = editor.lanePoints("t1", "volume");
    expect(Object.isFrozen(lane)).toBe(true);
    expect(Object.isFrozen(lane[0])).toBe(true);
  });

  test("the aggregate project point budget refuses oversized edits", () => {
    const editor = editorWith(1920 * 512);
    const lane4096: AutomationPoint[] = [];
    for (let i = 0; i < 4096; i++) lane4096.push({ tick: i * 120, value: 0.5, curve: "linear" });
    for (let track = 0; track < 16; track++) {
      editor.setLane(`track-${track}`, "volume", lane4096.map(point => ({ ...point })));
    }
    expect(editor.totalPoints()).toBe(65536);
    const beforeHistory = editor.historySize();
    const beforePoints = editor.totalPoints();
    const rejected = editor.setLane("track-16", "volume", lane4096.map(point => ({ ...point })));
    expect(rejected).toBe(false);
    expect(editor.totalPoints()).toBe(beforePoints);
    expect(editor.historySize()).toBe(beforeHistory);
    expect(editor.lanePoints("track-16", "volume").length).toBe(0);
  });

  test("selectPoints replaces the selection exactly", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.3);
    editor.addPoint("t1", "volume", 480, 0.5);
    editor.addPoint("t1", "volume", 960, 0.7);
    editor.selectPoint("t1", "volume", 0);
    editor.selectPoint("t1", "volume", 480, true);
    editor.selectPoints("t1", "volume", [960]);
    expect(editor.selectedTicks("t1", "volume")).toEqual([960]);
    expect(editor.selection().length).toBe(1);
  });

  test("recorded spans merge through mergePoints without losing neighbouring lanes", () => {
    const editor = editorWith();
    editor.addPoint("t1", "volume", 0, 0.2);
    editor.addPoint("t2", "pan", 240, -0.4);
    editor.mergePoints("t1", "volume", [{ tick: 480, value: 0.6, curve: "linear" }]);
    expect(editor.lanePoints("t1", "volume").length).toBe(2);
    expect(editor.lanePoints("t2", "pan")[0].value).toBe(-0.4);
  });
});
