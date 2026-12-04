// Execute the actual WebAudio worklet DSP classes with deterministic sample
// clock and a minimal port host. Only browser facilities are substituted.
// Each preset gets normal note-off, explicit patch retirement, and queue pressure.
import {MACHINES} from "../src/machines";
import {buildMachinePresetPatch,engineKindForMachine} from "../src/studio/track-engine";
import assert from "node:assert/strict";
const g=globalThis as any;
const ctors=new Map<string,any>();
g.sampleRate=44100;g.currentFrame=0;g.currentTime=0;
g.AudioWorkletProcessor=class{port={onmessage:null as any,messages:[] as any[],postMessage(m:any){this.messages.push(m);}}};
g.registerProcessor=(name:string,ctor:any)=>ctors.set(name,ctor);
await import("../src/engine/worklet/sy1-processor");
await import("../src/engine/worklet/analog-processor");
await import("../src/engine/worklet/fm-processor");
await import("../src/engine/worklet/strings-processor");
await import("../src/engine/worklet/vector-processor");
const names:Record<string,string>={hq:"sy1-voices",analog:"sy1-analog",fm:"sy1-fm",strings:"sy1-strings",vector:"sy1-vector"};
const fail:string[]=[];let count=0;const machineCounts:Record<string,number>={};
for(const rate of [44100,48000]){
  g.sampleRate=rate;
  for(const machine of MACHINES.filter(m=>m.kind==="synth")){
    const kind=engineKindForMachine(machine),Ctor=ctors.get(names[kind]);assert.ok(Ctor,kind);
    for(const preset of machine.presets){
      const label=machine.id+"/"+preset.id+"@"+rate;
      try{
        const {patch}=buildMachinePresetPatch(machine.id,preset.id);
        assert.equal(patch.hold,"off");
        for(const [k,v] of Object.entries(patch))if(typeof v==="number")assert.ok(Number.isFinite(v),k);
        const p=new Ctor(),left=new Float32Array(128),right=new Float32Array(128),out=[[left,right]];
        g.currentFrame=0;g.currentTime=0;
        const msg=(m:any)=>p.port.onmessage({data:m});
        const voices=()=>p.eng?.voices??p.voices;
        let peak=0;
        const block=()=>{left.fill(0);right.fill(0);p.process([],out);g.currentFrame+=128;g.currentTime=g.currentFrame/rate;
          for(let i=0;i<128;i++){assert.ok(Number.isFinite(left[i])&&Number.isFinite(right[i]),"nonfinite PCM");peak=Math.max(peak,Math.abs(left[i]),Math.abs(right[i]));}};
        const render=(sec:number)=>{for(let i=0;i<Math.ceil(sec*rate/128);i++)block();};
        const active=()=>voices().filter((v:any)=>v.active);
        const note=(id:number,midi:number)=>msg({t:"on",id,midi,cents:0,vel:.85,at:0});
        msg({t:"patch",patch});
        note(1,60);render(.20);
        assert.ok(active().length>0,"note-on did not create an active voice");
        msg({t:"off",id:1,at:0});block();
        assert.ok(active().every((v:any)=>v.released),"note-off did not release");
        const release=Math.max(.01,Number(patch.aR)||0,...[1,2,3,4].map(i=>Number(patch["op"+i+"R"])||0));
        const limit=Math.ceil((release*4+1)*rate/128);
        for(let i=0;active().length&&i<limit;i++)block();
        assert.equal(active().length,0,"voice remains active beyond envelope budget");
        assert.ok(peak>1e-8,"silent preset");
        note(2,64);render(.04);msg({t:"off",id:2,at:0});block();
        // Explicit preset switch must retire the previous dry voice even if
        // it was already in a very long release. Normal note-off was tested above.
        msg({t:"alloff",fast:true});msg({t:"patch",patch:{...patch,aR:6}});render(.45);
        assert.equal(active().length,0,"stale voice survived preset switch");
        // Late pending events are cancelled when a queue is exhausted.
        note(3,67);block();
        for(let i=0;i<4096;i++){msg({t:"on",id:100+i,midi:60,at:g.currentTime+60});if(p.port.messages.some((m:any)=>m.t==="voice-queue-overflow"))break;}
        assert.ok(p.port.messages.some((m:any)=>m.t==="voice-queue-overflow"),"queue overflow not reported");
        render(.45);assert.equal(active().length,0,"overflow left a sounding voice");
        count++;machineCounts[machine.id]=(machineCounts[machine.id]??0)+1;
      }catch(error){const detail=label+": "+String(error);fail.push(detail);console.error("PRESET FAIL",detail);}
    }
  }
}
console.log("PRESET AUDIT",JSON.stringify({count,machineCounts,fail}));
assert.deepEqual(fail,[]);
