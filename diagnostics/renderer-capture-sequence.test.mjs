import assert from 'node:assert/strict';
import {encodeOrdinal,decodeOrdinal,RendererSequenceWriter,RendererSequenceCapture} from './renderer-capture-sequence.mjs';
for(const n of [0,127,65535,65536,123456789,4294967295]){
 const marker=Float32Array.from(encodeOrdinal(n));assert.equal(decodeOrdinal(...marker),n);
}
for(const n of [-1,1.5,4294967296])assert.throws(()=>encodeOrdinal(n));
for(const x of [[0,1],[NaN,1],[.1,1],[2,1]])assert.throws(()=>decodeOrdinal(...x));
const start=131,end=70001;
const w=new RendererSequenceWriter(start,end),c=new RendererSequenceCapture(start,end);
let i=0;
while(i<end+128){
 const n=[32,64,128,257][i%4],l=Float32Array.from({length:n},(_,j)=>Math.sin(i+j)),r=Float32Array.from(l,x=>-x);
 const marker=[new Float32Array(n),new Float32Array(n)];
 w.write(marker,l,r);c.append([l,r],marker);i+=n;
}
assert(w.complete&&c.complete);assert.deepEqual(c.left,w.left);assert.deepEqual(c.right,w.right);
function quantum(first,n=128){
 const l=new Float32Array(n).fill(.25),r=new Float32Array(n).fill(-.5),lo=new Float32Array(n),hi=new Float32Array(n);
 for(let i=0;i<n;i++)[lo[i],hi[i]]=encodeOrdinal(first+i);
 return [[l,r],[lo,hi]];
}
for(const wrong of [0,256]){
 const c=new RendererSequenceCapture(1,300);c.append(...quantum(0));
 assert.throws(()=>c.append(...quantum(wrong)),/discontinuity/);
 assert.throws(()=>c.append(...quantum(128)),/terminal/);assert(!c.complete);
}
assert.throws(()=>new RendererSequenceCapture(100,300).append(...quantum(101)),/Missed/);
const bad=quantum(0);bad[0][0][10]=NaN;
assert.throws(()=>new RendererSequenceCapture(0,200).append(...bad),/Non-finite/);
assert.throws(()=>new RendererSequenceCapture(0,200).append([new Float32Array(128)],bad[1]),/quantum/);
console.log('PASS source ordinal boundaries, exact stereo PCM, wrap across 16-bit word, missing/repeated/corrupt input fails closed');
