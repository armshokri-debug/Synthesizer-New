// Transport ownership contract: the explicit state machine that the audit's
// invariant 1 requires, exercised without audio, DOM or timers.
// These cases encode A06 (Stop/Pause and recording across an asynchronous
// finalization), A09 (capture opens at the anchor, never during count-in) and
// A15 (pause retains position, explicit Stop rewinds), plus the overlapping
// Stop/Play rule from the MOWJ real-time closure.
import { describe, expect, test } from "bun:test";
import { StudioTransportMachine } from "../src/studio/transport-state";

describe("transport state machine", () => {
  test("Play unlocks inside the gesture and anchors the clock only after preparation", () => {
    const machine = new StudioTransportMachine(960);
    const start = machine.request("play");
    expect(start.actions).toEqual(["unlock-audio", "prepare"]);
    expect(start.state.phase).toBe("preparing");
    const playing = machine.settle(start.state.epoch, "ready");
    expect(playing.actions).toEqual(["resume-context", "start-clock"]);
    expect(playing.state.phase).toBe("playing");
    expect(playing.state.tick).toBe(960);
  });

  test("A repeated completion while playing cannot restart the audio", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("play");
    machine.settle(start.state.epoch, "ready");
    const duplicate = machine.settle(start.state.epoch, "ready");
    expect(duplicate.refusal).toBe("stale");
    expect(duplicate.actions).toEqual([]);
    expect(duplicate.state.phase).toBe("playing");
  });

  test("Stop during preparation discards the preparation instead of starting late", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("play", { tick: 480 });
    expect(start.state.phase).toBe("preparing");
    const stopped = machine.request("stop");
    expect(stopped.actions).toEqual(["rewind"]);
    expect(stopped.state.phase).toBe("stopped");
    expect(stopped.state.tick).toBe(0);
    const late = machine.settle(start.state.epoch, "ready");
    expect(late.refusal).toBe("stale");
    expect(late.actions).toEqual([]);
    expect(machine.getState().phase).toBe("stopped");
  });

  test("A15: pause retains the musical position and an explicit Stop rewinds it", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("play", { tick: 720 });
    machine.settle(start.state.epoch, "ready");
    const pause = machine.request("pause");
    expect(pause.actions).toEqual(["cancel-future-events", "hold-position"]);
    expect(pause.state.tick).toBe(720);
    expect(pause.state.phase).toBe("stopped");
    const stop = machine.request("stop");
    expect(stop.actions).toEqual(["rewind"]);
    expect(stop.state.tick).toBe(0);
  });

  test("Stop at rest is refused and refuses to mutate the state", () => {
    const machine = new StudioTransportMachine();
    const before = machine.getState();
    const stop = machine.request("stop");
    expect(stop.refusal).toBe("illegal");
    expect(machine.getState()).toEqual(before);
  });

  test("Record during playback punches in without restarting the clock", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("play");
    const playing = machine.settle(start.state.epoch, "ready");
    const punch = machine.request("record");
    expect(punch.actions).toEqual(["start-capture"]);
    expect(punch.state.phase).toBe("recording");
    expect(punch.state.epoch).toBe(playing.state.epoch);
  });

  test("A06: stopping a recording finalizes the take and completes at rest", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("play");
    machine.settle(start.state.epoch, "ready");
    machine.request("record");
    const stop = machine.request("stop");
    expect(stop.actions).toEqual(["cancel-future-events", "finalize-take", "rewind"]);
    expect(stop.state.phase).toBe("stopping");
    const closed = machine.settle(stop.state.epoch, "ready");
    expect(closed.actions).toEqual([]);
    expect(closed.state.phase).toBe("stopped");
  });

  test("Play behind an in-flight Stop starts after that receipt settles", () => {
    const machine = new StudioTransportMachine();
    const record = machine.request("record");
    machine.settle(record.state.epoch, "ready");
    const stop = machine.request("stop");
    expect(stop.state.phase).toBe("stopping");
    const queued = machine.request("play");
    expect(queued.refusal).toBeNull();
    // The unlock stays inside the gesture even though nothing starts yet.
    expect(queued.actions).toEqual(["unlock-audio"]);
    expect(queued.state.phase).toBe("stopping");
    const prepared = machine.settle(queued.state.epoch, "ready");
    expect(prepared.actions).toEqual(["unlock-audio", "prepare"]);
    expect(prepared.state.phase).toBe("preparing");
    const playing = machine.settle(prepared.state.epoch, "ready");
    expect(playing.actions).toEqual(["resume-context", "start-clock"]);
    expect(playing.state.phase).toBe("playing");
  });

  test("A newer Stop invalidates the Play queued behind the previous receipt", () => {
    const machine = new StudioTransportMachine();
    const record = machine.request("record");
    machine.settle(record.state.epoch, "ready");
    const stop = machine.request("stop");
    const queued = machine.request("play");
    const newer = machine.request("stop");
    expect(newer.refusal).toBeNull();
    expect(newer.actions).toEqual([]);
    expect(newer.state.phase).toBe("stopping");
    const staleFinalize = machine.settle(queued.state.epoch, "ready");
    expect(staleFinalize.refusal).toBe("stale");
    expect(machine.getState().phase).toBe("stopping");
    const closed = machine.settle(newer.state.epoch, "ready");
    expect(closed.actions).toEqual([]);
    expect(closed.state.phase).toBe("stopped");
    expect(closed.state.pendingPlayEpoch).toBeNull();
  });

  test("A09: count-in never opens capture and a Stop during it never finalizes", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("record", { countInBeats: 4 });
    expect(start.state.countInBeats).toBe(4);
    const countIn = machine.settle(start.state.epoch, "ready");
    expect(countIn.actions).toEqual(["resume-context", "start-clock", "start-count-in"]);
    expect(countIn.actions).not.toContain("start-capture");
    expect(countIn.state.phase).toBe("countIn");
    machine.advance(320);
    expect(machine.getState().tick).toBe(320);
    const stop = machine.request("stop");
    expect(stop.actions).toEqual(["cancel-future-events", "rewind"]);
    expect(stop.actions).not.toContain("finalize-take");
    expect(machine.beginCapture().refusal).toBe("illegal");
  });

  test("A count-in release opens capture at the anchor under the same epoch", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("record", { countInBeats: 2 });
    const countIn = machine.settle(start.state.epoch, "ready");
    const capture = machine.beginCapture();
    expect(capture.actions).toEqual(["start-capture"]);
    expect(capture.state.phase).toBe("recording");
    expect(capture.state.epoch).toBe(countIn.state.epoch);
  });

  test("A failed preparation leaves the transport at rest without capture", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("record");
    const failed = machine.settle(start.state.epoch, "failed");
    expect(failed.actions).toEqual([]);
    expect(failed.state.phase).toBe("stopped");
    expect(failed.state.recordIntent).toBe(false);
    expect(machine.isRunning()).toBe(false);
  });

  test("A second Play or Record during preparation is refused without mutation", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("record");
    const before = machine.getState();
    expect(machine.request("record").refusal).toBe("in-flight");
    expect(machine.getState()).toEqual(before);
    expect(machine.request("play").refusal).toBe("in-flight");
    expect(machine.getState()).toEqual(before);
    expect(machine.settle(start.state.epoch, "ready").state.phase).toBe("recording");
  });

  test("Seek is refused while a run owns the graph or the capture boundary", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("play");
    expect(machine.request("seek", { seekTick: 60 }).refusal).toBe("in-flight");
    machine.settle(start.state.epoch, "ready");
    const seek = machine.request("seek", { seekTick: 60 });
    expect(seek.actions).toEqual(["seek"]);
    expect(seek.state.tick).toBe(60);
    machine.request("record");
    expect(machine.request("seek", { seekTick: 120 }).refusal).toBe("in-flight");
    expect(machine.getState().tick).toBe(60);
  });

  test("Toggle maps to Play, Pause and a queued Play behind a receipt", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("toggle");
    expect(start.state.phase).toBe("preparing");
    machine.settle(start.state.epoch, "ready");
    const pause = machine.request("toggle");
    expect(pause.actions).toEqual(["cancel-future-events", "hold-position"]);
    expect(pause.state.phase).toBe("stopped");
    const other = new StudioTransportMachine();
    const record = other.request("record");
    other.settle(record.state.epoch, "ready");
    other.request("stop");
    const queued = other.request("toggle");
    expect(queued.actions).toEqual(["unlock-audio"]);
    expect(queued.state.phase).toBe("stopping");
  });

  test("Pausing a start aborts the preparation and keeps the position", () => {
    const machine = new StudioTransportMachine();
    const start = machine.request("play", { tick: 480 });
    const pause = machine.request("pause");
    expect(pause.actions).toEqual(["hold-position"]);
    expect(pause.state.phase).toBe("stopped");
    expect(pause.state.tick).toBe(480);
    expect(machine.settle(start.state.epoch, "ready").refusal).toBe("stale");
  });

  test("The native owner adopts its run without emitting engine actions", () => {
    const machine = new StudioTransportMachine();
    const recording = machine.adopt(true, true, 1920);
    expect(recording.phase).toBe("recording");
    expect(recording.recordIntent).toBe(true);
    expect(recording.tick).toBe(1920);
    const stopped = machine.adopt(false, false, 1920);
    expect(stopped.phase).toBe("stopped");
    expect(stopped.recordIntent).toBe(false);
    expect(machine.isRunning()).toBe(false);
  });

  test("Only the running render clock owns the musical position", () => {
    const machine = new StudioTransportMachine(240);
    expect(machine.advance(2000).tick).toBe(240);
    const start = machine.request("play");
    machine.settle(start.state.epoch, "ready");
    expect(machine.advance(2000).tick).toBe(2000);
    expect(machine.advance(-5).tick).toBe(0);
  });
});
