import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { trimCaptureWindow, validateCaptureChunk } from "../src/studio/recording-window";

test("capture protocol accepts only contiguous bounded stereo chunks", () => {
  const l = new Float32Array([1, 2, 3, 4]), r = new Float32Array([5, 6, 7, 8]);
  const chunk = { l, r, frame: 100, count: 3 };
  expect(validateCaptureChunk(chunk, 100)?.count).toBe(3);
  expect(validateCaptureChunk(chunk, 103)).toBeNull();
  expect(validateCaptureChunk(chunk, null)).toBeNull();
  expect(validateCaptureChunk({ ...chunk, count: 5 }, 100)).toBeNull();
  expect(validateCaptureChunk({ ...chunk, count: 1.5 }, 100)).toBeNull();
  expect(validateCaptureChunk({ ...chunk, r: new Float32Array(2) }, 100)).toBeNull();
  const valid = validateCaptureChunk(chunk, 100)!;
  const trimmed = trimCaptureWindow([[valid.left], [valid.right]], 100, 101, 105);
  expect(trimmed.frames).toBe(2);
  expect(trimmed.missingFrames).toBe(2);
  expect(Array.from(trimmed.chunks[0][0])).toEqual([2, 3]);
});

for (const pooled of [false, true]) {
  test("real recorder emits exact frames and stops on discontinuity: pooled=" + pooled, () => {
    const messages: any[] = [];
    let Processor: any;
    const context = {
      Float32Array, currentFrame: 1000, currentTime: 1000 / 48000, sampleRate: 48000,
      AudioWorkletProcessor: class { port = { postMessage: (data: any) => messages.push(data), onmessage: (_e: any) => {} }; },
      registerProcessor: (_name: string, ctor: any) => { Processor = ctor; }
    };
    runInNewContext(readFileSync(new URL("../public/sy1-recorder-worklet.js", import.meta.url), "utf8"), context);
    const recorder = new Processor({ processorOptions: { pooled } });
    const input = [[new Float32Array(128).fill(.25), new Float32Array(128).fill(-.5)]];
    for (let i = 0; i < 64; i++) {
      context.currentFrame = 1000 + i * 128; context.currentTime = context.currentFrame / 48000;
      expect(recorder.process(input)).toBe(true);
    }
    const chunks = messages.filter(m => m.l);
    expect(messages[0].frame).toBe(1000);
    expect(chunks[0].frame).toBe(1000);
    expect(validateCaptureChunk(chunks[0], 1000)?.count).toBe(8064);
    context.currentFrame += 256; context.currentTime = context.currentFrame / 48000;
    expect(recorder.process(input)).toBe(false);
    const tail = messages.filter(m => m.l)[1];
    expect(tail.frame).toBe(9064);
    expect(validateCaptureChunk(tail, 9064)?.count).toBe(128);
    expect(messages.at(-1).error).toContain("discontinuity");
  });
}

for (const pooled of [false, true]) {
  test("recorder stopAt waits for an exact future sample: pooled=" + pooled, () => {
    const messages: any[] = [];
    let Processor: any;
    const context = {
      Float32Array, currentFrame: 1000, currentTime: 1000 / 48000, sampleRate: 48000,
      AudioWorkletProcessor: class { port = { postMessage: (data: any) => messages.push(data), onmessage: (_e: any) => {} }; },
      registerProcessor: (_name: string, ctor: any) => { Processor = ctor; }
    };
    runInNewContext(readFileSync(new URL("../public/sy1-recorder-worklet.js", import.meta.url), "utf8"), context);
    const recorder = new Processor({ processorOptions: { pooled } });
    const input = [[new Float32Array(128).fill(.25), new Float32Array(128).fill(-.5)]];
    expect(recorder.process(input)).toBe(true);
    recorder.port.onmessage({data:{type:"stopAt",frame:1167}});
    expect(messages.some(m=>m.done)).toBe(false);
    context.currentFrame=1128;context.currentTime=1128/48000;
    expect(recorder.process(input)).toBe(false);
    expect(validateCaptureChunk(messages.find(m=>m.l),1000)?.count).toBe(167);
    expect(messages.at(-1).done).toBe(true);
  });
}

test("external capture warms its input clock before declaring a take, then rejects every gap", () => {
  const messages: any[] = [];
  let Processor: any;
  const context = {
    Float32Array, currentFrame: 0, currentTime: 0, sampleRate: 48000,
    AudioWorkletProcessor: class { port = { postMessage: (data: any) => messages.push(data), onmessage: (_e: any) => {} }; },
    registerProcessor: (_name: string, ctor: any) => { Processor = ctor; }
  };
  runInNewContext(readFileSync(new URL("../public/sy1-recorder-worklet.js", import.meta.url), "utf8"), context);
  const recorder = new Processor({ processorOptions: { pooled: true, external: true } });
  const input = [[new Float32Array(128).fill(.25), new Float32Array(128).fill(-.5)]];
  const out = [[new Float32Array(128)]];
  const render = (frame: number, inputs = input) => {
    context.currentFrame=frame; context.currentTime=frame/48000;
    return recorder.process(inputs,out);
  };
  expect(render(0,[[]])).toBe(true);
  for(let i=0;i<8;i++) expect(render(128+i*128)).toBe(true);
  expect(messages.length).toBe(0);
  // A pre-start device clock change resets only the readiness window.
  for(let i=0;i<32;i++) expect(render(2048+i*128)).toBe(true);
  expect(messages.length).toBe(0);
  expect(render(6144)).toBe(true);
  expect(messages[0].frame).toBe(6144);
  expect(messages[0].warmGaps).toBe(1);
  expect(render(6400)).toBe(false);
  expect(messages.at(-1).expectedFrame).toBe(6272);
  expect(messages.at(-1).actualFrame).toBe(6400);
  expect(validateCaptureChunk(messages.find(m=>m.l),6144)?.count).toBe(128);
});

for(const delta of [0,256]) {
  test("recorder never silently accepts a repeated or missing quantum: delta="+delta,()=>{
    const messages:any[]=[];let Processor:any;
    const context={Float32Array,currentFrame:1024,currentTime:1024/48000,sampleRate:48000,
      AudioWorkletProcessor:class{port={postMessage:(data:any)=>messages.push(data),onmessage:(_e:any)=>{}};},
      registerProcessor:(_name:string,ctor:any)=>{Processor=ctor;}};
    runInNewContext(readFileSync(new URL("../public/sy1-recorder-worklet.js",import.meta.url),"utf8"),context);
    const recorder=new Processor({processorOptions:{pooled:true}});
    const input=[[new Float32Array(128).fill(.25),new Float32Array(128).fill(-.5)]];
    expect(recorder.process(input)).toBe(true);
    context.currentFrame+=delta;context.currentTime=context.currentFrame/48000;
    expect(recorder.process(input)).toBe(false);
    const chunk=messages.find(m=>m.l),fault=messages.at(-1);
    expect(validateCaptureChunk(chunk,1024)?.count).toBe(128);
    expect(fault.expectedFrame).toBe(1152);
    expect(fault.actualFrame).toBe(1024+delta);
    expect(fault.previousTime).toBe(1024/48000);
    expect(fault.actualTime).toBe((1024+delta)/48000);
    expect(fault.error).toContain("discontinuity");
  });
}


for(const rate of [44100,48000]) {
  test("scheduled capture excludes startup clock gaps and starts at exact sub-quantum frame: "+rate,()=>{
    const messages:any[]=[];let Processor:any;
    const context={Float32Array,currentFrame:0,currentTime:0,sampleRate:rate,
      AudioWorkletProcessor:class{port={postMessage:(data:any)=>messages.push(data),onmessage:(_e:any)=>{}};},
      registerProcessor:(_name:string,ctor:any)=>{Processor=ctor;}};
    runInNewContext(readFileSync(new URL("../public/sy1-recorder-worklet.js",import.meta.url),"utf8"),context);
    const rec=new Processor({processorOptions:{pooled:true,scheduled:true}});
    const input=[[Float32Array.from({length:128},(_,i)=>i),new Float32Array(128).fill(.5)]];
    const render=(frame:number)=>{context.currentFrame=frame;context.currentTime=frame/rate;return rec.process(input);};
    expect(render(0)).toBe(true);
    expect(render(0)).toBe(true);
    expect(render(256)).toBe(true);
    expect(messages).toEqual([{ready:true}]);
    rec.port.onmessage({data:{type:"startAt",frame:551}});
    expect(render(384)).toBe(true);
    expect(render(512)).toBe(true);
    expect(messages[1].frame).toBe(551);
    expect(render(640)).toBe(true);
    rec.port.onmessage({data:{type:"stopAt",frame:800}});
    expect(render(768)).toBe(false);
    const chunk=validateCaptureChunk(messages.find(m=>m.l),551)!;
    expect(chunk.count).toBe(249);
    expect(chunk.left[0]).toBe(39);
    expect(messages.at(-1).done).toBe(true);
  });
}
for(const kind of ["late","repeat","gap"]) {
  test("scheduled capture rejects "+kind+" at or inside the take",()=>{
    const messages:any[]=[];let Processor:any;
    const context={Float32Array,currentFrame:0,currentTime:0,sampleRate:48000,
      AudioWorkletProcessor:class{port={postMessage:(data:any)=>messages.push(data),onmessage:(_e:any)=>{}};},
      registerProcessor:(_name:string,ctor:any)=>{Processor=ctor;}};
    runInNewContext(readFileSync(new URL("../public/sy1-recorder-worklet.js",import.meta.url),"utf8"),context);
    const rec=new Processor({processorOptions:{scheduled:true}});
    const input=[[new Float32Array(128),new Float32Array(128)]];
    const render=(frame:number)=>{context.currentFrame=frame;context.currentTime=frame/48000;return rec.process(input);};
    expect(render(0)).toBe(true);
    rec.port.onmessage({data:{type:"startAt",frame:256}});
    if(kind==="late")expect(render(384)).toBe(false);
    else {expect(render(256)).toBe(true);expect(render(kind==="repeat"?256:512)).toBe(false);}
    expect(messages.at(-1).error).toContain(kind==="late"?"missed scheduled start":"discontinuity");
  });
}

for(const kind of ["labels","missing","duplicate","nonfinite","marker","missingStereo"]){
  test("renderer-owned recorder sequence: "+kind,()=>{
    const messages:any[]=[];let Processor:any;
    const context={Float32Array,currentFrame:0,currentTime:0,sampleRate:48000,
      AudioWorkletProcessor:class{port={postMessage:(data:any)=>messages.push(data),onmessage:(_e:any)=>{}};},
      registerProcessor:(_name:string,ctor:any)=>{Processor=ctor;}};
    runInNewContext(readFileSync(new URL("../public/sy1-recorder-worklet.js",import.meta.url),"utf8"),context);
    const rec=new Processor({processorOptions:{pooled:true,scheduled:true,sequence:true}});
    const render=(ordinal:number,raw:number,corrupt=false)=>{
      context.currentFrame=raw;context.currentTime=raw/48000;
      const L=Float32Array.from({length:128},(_,i)=>(ordinal+i)/1024),R=Float32Array.from(L,x=>-x);
      const lo=new Float32Array(128),hi=new Float32Array(128);
      for(let i=0;i<128;i++){const n=ordinal+i;lo[i]=(n%65536+1)/65536;hi[i]=(n>=131&&n<339?-1:1)*(Math.floor(n/65536)+1)/65536;}
      if(corrupt&&kind==="nonfinite")L[15]=NaN;
      if(corrupt&&kind==="marker")lo[15]=0;
      return rec.process([corrupt&&kind==="missingStereo"?[L]:[L,R],[lo,hi]],[[new Float32Array(128)]]);
    };
    expect(render(0,1000)).toBe(true);
    expect(render(128,1000)).toBe(true);
    if(kind==="labels"){
      expect(render(256,1256)).toBe(false);
      const chunk=validateCaptureChunk(messages.find(m=>m.l),131)!;
      expect(chunk.count).toBe(208);
      expect(chunk.left[0]).toBe(131/1024);
      expect(chunk.right[207]).toBe(-338/1024);
      expect(messages.at(-1)).toEqual({done:true,endOrdinal:339,clockGaps:2});
    }else{
      expect(render(kind==="missing"?384:kind==="duplicate"?128:256,1128,true)).toBe(false);
      expect(messages.at(-1).error).toBeTruthy();
      expect(messages.some(m=>m.done)).toBe(false);
    }
  });
}
