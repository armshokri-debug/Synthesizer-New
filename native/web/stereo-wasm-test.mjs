import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const {instance:{exports:e}}=await WebAssembly.instantiate(readFileSync(process.argv[2]));
const saturate=x=>x>3?1:x< -3?-1:(x*(27+x*x))/(27+9*(x*x));
const inputs=[-Infinity,-10,-3,-2.9999,-1,-0,0,.1,.7,1,2.9999,3,10,Infinity,NaN];
let count=0;
for(const l of inputs)for(const r of inputs)for(const a of inputs)for(const b of [-3,-0,0,.23,3,NaN]){
 const ptr=e.stereo_probe(l,r,a,b);const actual=new Float64Array(e.memory.buffer,ptr,12);
 const expected=[l+a,r+b,l-a,r-b,l*a,r*b,l/a,r/b,saturate(l),saturate(r),saturate(a),saturate(b)];
 for(let i=0;i<12;i++)assert.ok(Object.is(actual[i],expected[i]),`lane ${i}: ${actual[i]} != ${expected[i]}`);
 count+=12;
}
console.log(`PASS: ${count} WASM SIMD lane results match scalar including NaN, infinities and signed zero.`);
