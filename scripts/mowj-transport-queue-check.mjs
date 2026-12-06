// Drive the real worklet transport queue under deterministic delivery delay.
import assert from 'node:assert/strict';
let Processor;
globalThis.AudioWorkletProcessor=class{};
globalThis.registerProcessor=(_name,ctor)=>{Processor=ctor;};
globalThis.sampleRate=48000;
globalThis.currentFrame=100000;
await import('../src/engine/shared/studio-worklet.mjs');
function fixture(){
 const p=Object.create(Processor.prototype);
 Object.assign(p,{transportHead:0,transportTail:0,transportQueue:new Array(64),head:0,tail:0,frames:new Float64Array(1024),renderedEnd:100000,failed:false,messages:[]});
 p.port={postMessage:m=>p.messages.push(m)};return p;
}
const play={type:'transport',playing:true,beat:4,bpm:120,confirmQueue:true,id:37};
const p=fixture();
// A command sent 10,000 frames earlier is late at arrival.
p.queueTransport({...play,frame:90000});assert.equal(p.messages.at(-1).accepted,false);
// Relative startup is anchored by the owner, with precise count-in length.
p.queueTransport({...play,relativeFrames:96000+5760});
assert.deepEqual(p.messages.at(-1),{type:'transportQueued',id:37,frame:201760,queuedAtFrame:100000,accepted:true});
assert.equal(p.transportQueue[0].frame,201760);
// Pause is scheduled behind pending input and transport; strict explicit
// cross-graph cutovers must still reject late frames.
const q=fixture();q.tail=1;q.frames[0]=105000;
q.queueTransport({type:'transport',playing:false,useCurrentBeat:true,id:0,relativeFrames:512});
assert.equal(q.transportQueue[0].frame,105001);
q.queueTransport({...play,frame:99999});assert.equal(q.messages.at(-1).accepted,false);
const r=fixture();r.queueTransport({...play,relativeFrames:-1});assert.equal(r.messages.at(-1).accepted,false);
const fast=fixture();fast.queueTransport({...play,relativeFrames:480});
assert.equal(fast.transportQueue[0].frame,100480);
assert.equal(fast.messages.at(-1).queuedAtFrame,100000);
// A parked graph performs no DSP work until its first transport is queued.
const parked=fixture();parked.parked=true;parked.engine={render(){throw Error('parked DSP must not render');}};
const out=[[new Float32Array(128).fill(1),new Float32Array(128).fill(1)]];
assert.equal(parked.process([],out),true);assert.ok(out[0].every(ch=>ch.every(s=>s===0)));
assert.equal(parked.renderedEnd,100128);
const immediate=fixture();immediate.queueTransport({...play,relativeFrames:128});
assert.equal(immediate.transportQueue[0].frame,100128);
console.log('PASS render-owned transport start / pause, count-in frame acknowledgement, strict absolute cutover and pending MIDI ordering');

// Capture starts on the actual command frame even inside a render quantum.
const {StudioOutputMonitor}=await import('../src/engine/shared/studio-output.mjs');
const monitor=new StudioOutputMonitor(48000,true);
monitor.beginAligned(100005,37,99999,36);
const a=new Float32Array(128).fill(.25),b=new Float32Array(128).fill(-.5);
const l=new Float32Array(128),rr=new Float32Array(128);
for(let i=0;i<65;i++){
  globalThis.currentFrame=100000+i*128;
  assert.equal(monitor.copy(a,b,l,rr,0,128),true);
}
const aligned=monitor.snapshot().aligned;
assert.equal(aligned.frame,100005);assert.equal(aligned.id,37);
assert.equal(aligned.mixerFrame,99999);assert.equal(aligned.mixerId,36);
assert.equal(aligned.gap,false);assert.equal(aligned.left.length,8192);
assert.ok(aligned.left.every(v=>v===.25)&&aligned.right.every(v=>v===-.5));
assert.equal(monitor.snapshot().aligned,undefined);
const normal=new StudioOutputMonitor(48000);
normal.beginAligned(100005,37,99999,36);
assert.equal(normal.alignedLeft,null);
assert.equal(normal.snapshot().aligned,undefined);
console.log('PASS bounded opt-in PCM capture from exact renderer command frame');

// Stopped-tail ownership: no timeline/MIDI dispatch, no synthesis after
// the full quiet guard, and no early sleep during a delayed repeat.
globalThis.currentFrame=200000;
globalThis.sampleRate=48000;
const draining=fixture();
Object.assign(draining,{parked:false,parkDraining:false,retiredSamples:null,
  mixerHead:0,mixerTail:0,panic:false,firstPcmId:null,disposed:false});
let renders=0;
draining.engine={playing:()=>false,beatAt:()=>3.25,cycleAt:()=>2,
  renderClocked(l,r,start,n,panic){
    assert.equal(panic,renders===0);
    // A repeat arrives after 1.5 s of silence. No idle transition may
    // suppress it. The next complete two-second quiet interval can park.
    const audible=renders===562;
    l.fill(audible?.02:0,start,start+n);r.fill(audible?-.02:0,start,start+n);
    renders++;return true;
  }
};
draining.receive({type:'park',id:101});
assert.equal(draining.messages.at(-1).accepted,true);
assert.equal(draining.parkDraining,true);
for(let i=0;i<562;i++){
  assert.equal(draining.process([],out),true);
  assert.equal(draining.parkDraining,true);
  globalThis.currentFrame+=128;
}
assert.equal(draining.process([],out),true);
assert.equal(out[0][0][0],Math.fround(.02));
assert.equal(draining.parkQuietFrames,0);
globalThis.currentFrame+=128;
for(let i=0;i<750;i++){
  assert.equal(draining.process([],out),true);
  globalThis.currentFrame+=128;
}
assert.equal(draining.parkDraining,false);
const settledRenders=renders;
assert.equal(draining.process([],out),true);
assert.equal(renders,settledRenders);
assert.ok(out[0].every(ch=>ch.every(v=>v===0)));
assert.equal(draining.parkTailFrames,1313*128);
assert.equal(draining.parkQuietFrames,96000);
console.log('PASS stopped tail keeps delayed repeat, then parks without DSP after two seconds of silence');
