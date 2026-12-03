// Run only against a real compiled C++ WASM module. Never substitute JS audio.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {buildStudioTables,createStudioWasm} from '../../src/engine/shared/studio-wasm.mjs';
const module=await WebAssembly.compile(readFileSync(process.argv[2]??'public/shared-studio/studio.wasm'));
const project=JSON.parse(readFileSync(process.argv[3],'utf8'));
const tables=buildStudioTables(module);
function render(rate,block,loop=false,prepared){
 const engine=createStudioWasm(module,rate,project,undefined,prepared),l=new Float32Array(8192),r=new Float32Array(8192);
 try {
 if(loop)assert(engine.transport(0,127,true,true,0,.125));
 for(let i=0;i<l.length;i+=block){const n=Math.min(block,l.length-i);assert(loop?engine.renderClocked(l,r,i,n,false):engine.render(l,r,i,n,i*120/(rate*60),120,true,false));}
 assert(l.every(Number.isFinite)&&r.every(Number.isFinite));assert(l.some(x=>Math.abs(x)>1e-6)||r.some(x=>Math.abs(x)>1e-6));return [l,r];
 } finally {engine.dispose();}
}
for(const rate of [44100,48000])for(const loop of [false,true]){
 const ref=render(rate,32,loop);
 for(const block of [32,64,128,256])assert.deepEqual(render(rate,block,loop,tables),ref);
}
console.log('PASS: exact C++ WASM PCM with external oscillator tables, V12 project, 2 rates, 4 block sizes, direct and looped transport');
