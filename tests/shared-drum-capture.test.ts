import {expect,test} from "bun:test";
import {patternFrom,DRUM_NOTES} from "../src/engine/drums";
import {compileSharedDrumScore,SharedDrumTake} from "../src/studio/shared-drum-capture";
import type {SynthPatch} from "../src/engine/params";
import type {StudioMidiEvent} from "../src/studio/types";
const patch={drumSwing:0,drumAccent:.5} as SynthPatch;
test("drum score uses selected bar phase and exact PPQ, and preserves existing notes",()=>{
  const existing:StudioMidiEvent[]=[{type:"noteOn",tick:1920,midi:DRUM_NOTES.kick,velocity:.4},{type:"noteOff",tick:1950,midi:DRUM_NOTES.kick}];
  const score=compileSharedDrumScore(patternFrom(16,{kick:"x...X"}),patch,120,existing,1920,1920,5760);
  expect(score.hits.map(h=>h.tick)).toEqual([2400,3840,4320]);
  expect(score.events.filter(e=>e.type==="noteOn").map(e=>e.tick)).toEqual([1920,2400,3840,4320]);
  expect(score.events.filter(e=>e.type==="noteOff").length).toBe(4);
  const triple=compileSharedDrumScore(patternFrom(12,{kick:"x"}),patch,95,[],1920,1920,5760);
  expect(triple.hits.map(h=>h.tick)).toEqual([1920,3360,4800]);
});
test("capture follows confirmed audio clock and records no preroll, future hits or loop duplicates",()=>{
  const {hits}=compileSharedDrumScore(patternFrom(16,{kick:"x...X"}),patch,120,[],1920,1920,3840);
  const take=new SharedDrumTake([{trackId:"d",hits}],1920,1000,1920,3840,true,960/48000);
  const captured:number[]=[];
  const emit=(_id:string,h:{tick:number})=>captured.push(h.tick);
  take.advance({beat:4,frame:999,cycle:0,playing:false},emit);
  expect(captured).toEqual([]);
  take.advance({beat:4.1,frame:3400,cycle:0,playing:true},emit);
  expect(captured).toEqual([1920]);
  take.advance({beat:4.1,frame:100000,cycle:1,playing:true},emit);
  expect(captured).toEqual([1920,2400]);
  take.advance({beat:5.5,frame:130000,cycle:1,playing:false},emit);
  expect(captured).toEqual([1920,2400]);
});
test("partial take commits only generated hits already rendered, with no second audition",()=>{
  const {hits}=compileSharedDrumScore(patternFrom(16,{kick:"x...X...x"}),patch,120,[],0,0,1920);
  const take=new SharedDrumTake([{trackId:"d",hits}],0,100,0,1920,false,.02);
  const captured:number[]=[];
  take.advance({beat:1.2,frame:30000,cycle:0,playing:false},(_id,h)=>captured.push(h.tick));
  expect(captured).toEqual([0,480]);
});

test("punch-in starts on a running cycle, not at the beginning of the loop",()=>{
  const {hits}=compileSharedDrumScore(patternFrom(16,{kick:"x...X"}),patch,120,[],0,0,1920);
  const take=new SharedDrumTake([{trackId:"d",hits}],200,10000,0,1920,true,.02,2);
  const out:number[]=[];
  take.advance({beat:1.2,frame:29000,cycle:2,playing:true},(_id,h)=>out.push(h.tick));
  expect(out).toEqual([480]);
});
