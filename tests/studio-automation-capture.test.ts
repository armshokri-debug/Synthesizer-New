import { describe, expect, test } from "bun:test";
import { createStudioEngine, type SY1StudioEngine } from "../src/studio/studio-engine";
import { STUDIO_TICKS_PER_BAR } from "../src/studio/types";

function fixture(): { engine: SY1StudioEngine; trackId: string; generation: number } {
  const engine = createStudioEngine({ isolatedTempo: true, initialBpm: 120, clockNow: () => 0 });
  return { engine, trackId: engine.getTracks()[0].id, generation: engine.projectSession.getGeneration() };
}

describe("automation capture — Touch/Latch on mixer gestures", () => {
  test("a Touch fader gesture commits one undoable lane at stop", () => {
    const { engine, trackId, generation } = fixture();
    engine.setAutomationRecordMode("touch");
    expect(engine.getAutomationRecordMode()).toBe("touch");
    engine.beginAutomationCapture();
    // Mirrors the mixer: the fader moves the track control and feeds the capture.
    engine.setTrackVolume(trackId, 1);
    engine.automationRecordGesture(trackId, "volume", 1);
    engine.seekToTick(240);
    engine.setTrackVolume(trackId, 0.5);
    engine.automationRecordGesture(trackId, "volume", 0.5);
    engine.seekToTick(480);
    engine.setTrackVolume(trackId, 0.25);
    engine.automationRecordGesture(trackId, "volume", 0.25);
    engine.automationRecordPointerUp();
    engine.finishAutomationCapture();
    const lane = engine.getProjectAutomation()?.[trackId]?.volume ?? [];
    expect(lane.map(point => point.tick)).toEqual([0, 240, 480]);
    expect(lane[0].value).toBe(1);
    expect(lane[1].value).toBeCloseTo(0.5, 10);
    expect(lane[2].value).toBeCloseTo(0.25, 10);
    // The committed capture is undoable exactly like a manual edit.
    expect(engine.canAutomationUndo()).toBe(true);
    engine.automationUndo(generation);
    expect(engine.getProjectAutomation()?.[trackId]?.volume?.length ?? 0).toBe(0);
    engine.dispose();
  });

  test("gestures are ignored when capture is off and latch keeps the release value", () => {
    const { engine, trackId } = fixture();
    engine.beginAutomationCapture(); // mode off: nothing is captured
    engine.setTrackVolume(trackId, 0.5);
    engine.automationRecordGesture(trackId, "volume", 0.5);
    engine.automationRecordPointerUp();
    engine.finishAutomationCapture();
    expect(engine.getProjectAutomation()?.[trackId]?.volume?.length ?? 0).toBe(0);
    // Switching to latch mid-session keeps the recorder consistent: the
    // release value carries into the committed lane.
    engine.setAutomationRecordMode("latch");
    engine.beginAutomationCapture();
    engine.setTrackPan(trackId, 0.3);
    engine.automationRecordGesture(trackId, "pan", 0.3);
    engine.automationRecordPointerUp();
    engine.finishAutomationCapture();
    const pan = engine.getProjectAutomation()?.[trackId]?.pan ?? [];
    expect(pan.length).toBe(1);
    expect(pan[0].value).toBeCloseTo(0.3, 10);
    engine.dispose();
  });

  test("a recorded span replaces exactly its window and preserves other automation", () => {
    const { engine, trackId, generation } = fixture();
    engine.replaceProjectAutomation(
      { [trackId]: { volume: [
        { tick: 0, value: 0.9, curve: "linear" },
        { tick: STUDIO_TICKS_PER_BAR * 4, value: 0.2, curve: "linear" }
      ] } },
      generation
    );
    engine.setAutomationRecordMode("touch");
    engine.beginAutomationCapture();
    engine.setTrackVolume(trackId, 0.4);
    engine.automationRecordGesture(trackId, "volume", 0.4);
    engine.automationRecordPointerUp();
    engine.finishAutomationCapture();
    const lane = engine.getProjectAutomation()?.[trackId]?.volume ?? [];
    // The recorded window (bar 1) is overwritten; the later point survives.
    expect(lane.length).toBe(2);
    expect(lane[0].value).toBe(0.4);
    expect(lane[1].tick).toBe(STUDIO_TICKS_PER_BAR * 4);
    expect(lane[1].value).toBe(0.2);
    engine.dispose();
  });

  test("capture history stays bounded and capture without spans is a no-op", () => {
    const { engine, trackId } = fixture();
    engine.setAutomationRecordMode("touch");
    for (let round = 0; round < 80; round++) {
      engine.beginAutomationCapture();
      engine.setTrackVolume(trackId, round % 2 ? 0.5 : 0.6);
      engine.automationRecordGesture(trackId, "volume", round % 2 ? 0.5 : 0.6);
      engine.automationRecordPointerUp();
      engine.finishAutomationCapture();
    }
    expect(engine.canAutomationUndo()).toBe(true);
    expect(engine.getAutomationHistorySize()).toBeLessThanOrEqual(64);
    // A capture session without gestures commits nothing and adds no history.
    const before = engine.getAutomationHistorySize();
    engine.beginAutomationCapture();
    engine.finishAutomationCapture();
    expect(engine.getAutomationHistorySize()).toBe(before);
    engine.dispose();
  });

  test("Latch carries the released value on transport ticks until Stop", async () => {
    let now=0;
    const engine=createStudioEngine({isolatedTempo:true,initialBpm:120,clockNow:()=>now});
    const trackId=engine.getTracks()[0].id;
    engine.setAutomationRecordMode("latch");
    engine.beginAutomationCapture();
    await engine.play();
    engine.setTrackVolume(trackId,.35);
    engine.automationRecordGesture(trackId,"volume",.35);
    engine.automationRecordPointerUp();
    now=.25;engine.stepScheduler(now);
    now=.5;engine.stepScheduler(now);
    engine.finishAutomationCapture();
    const lane=engine.getProjectAutomation()?.[trackId]?.volume??[];
    expect(lane.length).toBeGreaterThan(1);
    expect(lane.at(-1)!.tick).toBeGreaterThan(0);
    expect(lane.every(point=>Math.abs(point.value-.35)<1e-10)).toBe(true);
    await engine.stop();
    engine.dispose();
  });

  test("switching to Read commits the active gesture and stops further capture", () => {
    const {engine,trackId}=fixture();
    engine.setAutomationRecordMode("touch");
    engine.beginAutomationCapture();
    engine.setTrackPan(trackId,.4);
    engine.automationRecordGesture(trackId,"pan",.4);
    engine.setAutomationRecordMode("read");
    const committed=engine.getProjectAutomation()?.[trackId]?.pan??[];
    expect(committed.length).toBe(1);
    engine.setTrackPan(trackId,.8);
    engine.automationRecordGesture(trackId,"pan",.8);
    engine.automationRecordPointerUp();
    engine.finishAutomationCapture();
    expect(engine.getProjectAutomation()?.[trackId]?.pan).toEqual(committed);
    engine.dispose();
  });

  test("native transport transitions open, advance and commit Touch automation", () => {
    const {engine,trackId}=fixture();
    engine.setNativeSession({dispose(){},async stop(){},error(){}} as unknown as Parameters<typeof engine.setNativeSession>[0]);
    engine.setAutomationRecordMode("touch");
    engine.acceptNativeTransport(0,true,true);
    expect(engine.isRecording()).toBe(true);
    const track=engine.getTrack(trackId)!;
    track.volume=.4;
    engine.automationRecordGesture(trackId,"volume",.4);
    engine.acceptNativeTransport(240,true,true);
    track.volume=.8;
    engine.automationRecordGesture(trackId,"volume",.8);
    engine.automationRecordPointerUp();
    engine.acceptNativeTransport(480,false,false);
    const lane=engine.getProjectAutomation()?.[trackId]?.volume??[];
    expect(lane.map(point=>point.value)).toEqual([.4,.8]);
    expect(lane[0].tick).toBe(0);
    expect(lane[1].tick).toBe(240);
    expect(engine.isRecording()).toBe(false);
    engine.dispose();
  });

  test("native transport advances released Latch until the native stop receipt", () => {
    const {engine,trackId}=fixture();
    engine.setNativeSession({dispose(){},async stop(){},error(){}} as unknown as Parameters<typeof engine.setNativeSession>[0]);
    engine.setAutomationRecordMode("latch");
    engine.acceptNativeTransport(0,true,true);
    const track=engine.getTrack(trackId)!;
    track.volume=.35;
    engine.automationRecordGesture(trackId,"volume",.35);
    engine.automationRecordPointerUp();
    engine.acceptNativeTransport(240,true,true);
    engine.acceptNativeTransport(480,true,true);
    engine.acceptNativeTransport(720,false,false);
    const lane=engine.getProjectAutomation()?.[trackId]?.volume??[];
    expect(lane.length).toBeGreaterThanOrEqual(3);
    expect(lane[lane.length-1]!.tick).toBe(720);
    expect(lane.every(point=>Math.abs(point.value-.35)<1e-10)).toBe(true);
    engine.dispose();
  });
});

test("same-tick mixer changes commit the last value without rejecting Stop", async()=>{
  const {engine,trackId,generation}=fixture();
  engine.setAutomationRecordMode("touch");
  engine.beginAutomationCapture();
  engine.setTrackVolume(trackId,.2);
  engine.automationRecordGesture(trackId,"volume",.2);
  engine.setTrackVolume(trackId,.8);
  engine.automationRecordGesture(trackId,"volume",.8);
  engine.automationRecordPointerUp();
  await engine.stop();
  const lane=engine.getProjectAutomation()?.[trackId]?.volume??[];
  expect(lane.map(p=>p.tick)).toEqual([0]);
  expect(lane[0].value).toBeCloseTo(.8,10);
  engine.automationUndo(generation);
  expect(engine.getProjectAutomation()?.[trackId]?.volume??[]).toEqual([]);
  engine.dispose();
});

test("loop overdub commits bounded arrangement points and preserves lanes outside the loop",()=>{
  const {engine,trackId,generation}=fixture();
  engine.setBars(4);engine.setLoopRange(2,2);engine.setLoopEnabled(true);
  engine.replaceProjectAutomation({[trackId]:{volume:[
    {tick:0,value:.1,curve:"linear"},{tick:5000,value:.2,curve:"stepped"}]}},generation);
  engine.setAutomationRecordMode("touch");engine.beginAutomationCapture();
  const move=(tick:number,value:number)=>{engine.seekToTick(tick);engine.setTrackVolume(trackId,value);engine.automationRecordGesture(trackId,"volume",value);};
  move(3700,.4);move(3800,.6);move(1930,.8);move(2420,.9);
  engine.automationRecordPointerUp();engine.finishAutomationCapture();
  const lane=engine.getProjectAutomation()![trackId].volume;
  expect(lane.map(p=>p.tick)).toEqual([0,1920,1930,2420,3700,3800,3839,5000]);
  expect(lane[0].value).toBe(.1);expect(lane.at(-1)!.value).toBe(.2);
  expect(lane.find(p=>p.tick===2420)!.value).toBe(.9);
  engine.automationUndo(generation);
  expect(engine.getProjectAutomation()![trackId].volume.map(p=>p.tick)).toEqual([0,5000]);
  engine.dispose();
});
