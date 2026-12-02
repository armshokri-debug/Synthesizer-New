// Run on both real compiled binaries. Strict scalar/SIMD PCM parity; no mocks.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createStudioWasm} from '../../src/engine/shared/studio-wasm.mjs';
const [scalarPath,simdPath,fixture]=process.argv.slice(2);
if(!scalarPath||!simdPath||!fixture)throw Error('Usage: compare-wasm-variants.mjs <scalar.wasm> <simd.wasm> <prepared V12 JSON>');
const project=JSON.parse(readFileSync(fixture,'utf8'));
const modules=await Promise.all([scalarPath,simdPath].map(p=>WebAssembly.compile(readFileSync(p))));
let total=0;
for(const rate of [44100,48000])for(const n of [32,64,128,256]){
 const engines=modules.map(m=>createStudioWasm(m,rate,project));
 for(const e of engines)assert(e.transport(0,127,true,true,0,.5));
 const buffers=engines.map(()=>[new Float32Array(n),new Float32Array(n)]);
 let peak=0;
 for(let i=0;i<32768;i+=n){
  for(let j=0;j<2;j++)assert(engines[j].renderClocked(...buffers[j],0,n,false));
  for(let c=0;c<2;c++)for(let k=0;k<n;k++){
   const a=buffers[0][c][k],b=buffers[1][c][k];assert(Number.isFinite(a)&&Number.isFinite(b));assert(Object.is(a,b),`PCM mismatch rate ${rate}, block ${n}, sample ${i+k}, channel ${c}: ${a} vs ${b}`);peak=Math.max(peak,Math.abs(a));total++;
  }
 }
 assert(peak>1e-6,'Silent candidate');
}
console.log(`PASS: ${total} bit-identical scalar/SIMD WASM PCM samples; 2 rates, 4 block sizes, looped real V12 project.`);
