import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const dir=process.argv[2],fixtures=JSON.parse(readFileSync(process.argv[3],'utf8'));
const {createStudioWasm,buildStudioTables}=await import(pathToFileURL(dir+'/shared-studio/studio-wasm.mjs').href);
const module=new WebAssembly.Module(readFileSync(dir+'/shared-studio/studio.wasm'));
const tables=buildStudioTables(module);
const failures=[];let checked=0;
for(const rate of [44100,48000]){
  for(const {label,project} of fixtures){
    let r;
    try{
      r=createStudioWasm(module,rate,project,undefined,tables,1);
      assert.ok(r.transport(0,120,true,false,0,0,2049));
      const L=new Float32Array(128),R=new Float32Array(128);
      const block=()=>{assert.ok(r.renderClocked(L,R,0,128,false));let peak=0;for(let i=0;i<128;i++){assert.ok(Number.isFinite(L[i])&&Number.isFinite(R[i]));peak=Math.max(peak,Math.abs(L[i]),Math.abs(R[i]));}return peak;};
      assert.ok(r.live(0,0x90,60,108,true,0));
      let attack=0;
      for(let i=0;i<Math.ceil(rate*.75/128);i++)attack=Math.max(attack,block());
      assert.ok(attack>1e-8,'silent note-on');
      assert.ok(r.live(0,0x80,60,0,true,0));
      const p=project.tracks[0].nativePatch.patch;
      const budget=4*Math.max(.01,Number(p.aR)||0,...[1,2,3,4].map(i=>Number(p['op'+i+'R'])||0))+3;
      let quiet=0,peak=0;
      for(let i=0;i<Math.ceil(rate*budget/128);i++){
        peak=block();quiet=peak<2e-5?quiet+128:0;
        if(quiet>=rate*.5)break;
      }
      assert.ok(quiet>=rate*.5,'dry voice did not decay: peak='+peak+' release budget='+budget);
      checked++;
    }catch(error){const detail=label+'@'+rate+': '+String(error);failures.push(detail);console.error('WASM PRESET FAIL',detail);}
    finally{r?.dispose();r=null;global.gc?.();}
  }
}
console.log('WASM PRESET AUDIT',JSON.stringify({checked,expected:fixtures.length*2,failures}));assert.deepEqual(failures,[]);
