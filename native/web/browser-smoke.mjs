// Real Chromium OfflineAudioContext + AudioWorklet + actual compiled WASM.
// No mock DSP. Offline PCM equivalence is not deadline/real-device acceptance.
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { waitForCdp,CdpClient } from '../../scripts/studio-cdp.mjs';
const assets=process.argv[2]??'public/shared-studio',fixture=process.argv[3];
if(!fixture)throw Error('Usage: browser-smoke.mjs <WASM directory> <V12 payload JSON>');
const files=new Map([['/', ['text/html',Buffer.from('<!doctype html><title>SY-1 validation</title>')]],['/project.json',['application/json',readFileSync(fixture)]]]);
for(const name of ['studio.wasm','studio-worklet.mjs','studio-wasm.mjs'])files.set('/'+name,[name.endsWith('.wasm')?'application/wasm':'text/javascript',readFileSync(join(assets,name))]);
const server=createServer((req,res)=>{const f=files.get(req.url);if(!f){res.writeHead(404).end();return;}res.writeHead(200,{'Content-Type':f[0],'Cache-Control':'no-store'}).end(f[1]);});
server.listen(0,'127.0.0.1');await once(server,'listening');
const dir=mkdtempSync(join(tmpdir(),'sy1-shared-browser-')),port=Number(process.env.SY1_CDP_PORT??19284);
const proc=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage',`--user-data-dir=${dir}`,`--remote-debugging-port=${port}`,`http://127.0.0.1:${server.address().port}/`],{stdio:'ignore'});
let client;let watchdog;
try{
 const url=await waitForCdp(port,15000);client=new CdpClient(url);await client.connect();
 const result=await Promise.race([client.evaluate(`(async()=>{
 const {createStudioWasm}=await import('/studio-wasm.mjs');
 const module=await WebAssembly.compileStreaming(fetch('/studio.wasm'));
 const project=await (await fetch('/project.json')).json();
 const results=[];
 for(const rate of [44100,48000]){
  const length=32768,transport={beat:0,bpm:127,playing:true,loop:true,loopStart:0,loopEnd:.5};
  const ctx=new OfflineAudioContext(2,length,rate);
  await ctx.audioWorklet.addModule('/studio-worklet.mjs');
  const node=new AudioWorkletNode(ctx,'sy1-shared-studio-experimental',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2],processorOptions:{module,project,initialTransport:transport}});
  let errors=[];node.onprocessorerror=()=>errors.push('processorerror');node.port.onmessage=({data})=>{if(data.type==='error')errors.push(data.reason);};node.connect(ctx.destination);
  const rendered=await ctx.startRendering();const e=createStudioWasm(module,rate,project);
  if(!e.transport(0,127,true,true,0,.5))throw Error('reference transport rejected');
  const l=new Float32Array(length),r=new Float32Array(length);
  for(let i=0;i<length;i+=128)if(!e.renderClocked(l,r,i,128,false))throw Error('reference render failed');
  let peak=0,maxError=0;
  for(let c=0;c<2;c++){const a=rendered.getChannelData(c),b=c?r:l;for(let i=0;i<length;i++){if(!Number.isFinite(a[i])||!Number.isFinite(b[i]))throw Error('non-finite PCM');peak=Math.max(peak,Math.abs(a[i]));maxError=Math.max(maxError,Math.abs(a[i]-b[i]));}}
  if(errors.length||peak<1e-6||maxError>1e-7)throw Error(JSON.stringify({rate,errors,peak,maxError}));results.push({rate,length,peak,maxError});
 }
 return results;
 })()`),new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('Offline browser test timeout')),60000);})]);
 console.log('PASS: real WASM + Chromium AudioWorklet offline PCM equivalence',JSON.stringify(result));
}finally{
 clearTimeout(watchdog);client?.close();server.close();
 // Wait for Chromium to release its profile before removal. Preserve actual
 // render/test errors; never turn a cleanup race into an audio result.
 if(proc.exitCode===null&&proc.signalCode===null){
  const exited=once(proc,'exit');
  proc.kill();
  await Promise.race([exited,new Promise(r=>setTimeout(r,2500))]);
  if(proc.exitCode===null&&proc.signalCode===null){proc.kill('SIGKILL');await exited;}
 }
 rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
