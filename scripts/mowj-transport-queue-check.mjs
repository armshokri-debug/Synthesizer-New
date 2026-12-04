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
const {epochMs,...ack}=p.messages.at(-1);
assert.ok(Number.isFinite(epochMs));
assert.deepEqual(ack,{type:'transportQueued',id:37,frame:201760,queuedAtFrame:100000,accepted:true});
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
const mixed=fixture();mixed.parked=true;
mixed.mixerQueue=new Array(64);mixed.mixerHead=mixed.mixerTail=0;
const payload={tracks:[],focus:0};
const calls=[];
mixed.engine={
 prepareMixer(m){assert.equal(m,payload);return m;},
 applyMixer(m,prime){calls.push([m,prime]);return true;}
};
mixed.receiveControl({type:'mixer',payload});
assert.deepEqual(calls,[[payload,true]]);
assert.equal(mixed.mixerHead,mixed.mixerTail);
mixed.parked=false;
mixed.receiveControl({type:'mixer',payload});
assert.equal(mixed.mixerTail,1);
assert.equal(calls.length,1); // Playing changes retain the ramp and sample queue.
const immediate=fixture();immediate.renderedEnd=100128;immediate.queueTransport({...play,relativeFrames:0});
assert.equal(immediate.transportQueue[0].frame,100128);
console.log('PASS render-owned transport start / pause, count-in frame acknowledgement, strict absolute cutover and pending MIDI ordering');
