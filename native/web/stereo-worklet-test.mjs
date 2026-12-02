// Exercises the real shared SIMD helper inside Chromium's AudioWorklet.
// This is a kernel test, NOT a full Studio or real-time device test.
import {createServer} from 'node:http';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {CdpClient,waitForCdp} from '../../scripts/studio-cdp.mjs';
const wasm=readFileSync(process.argv[2]);
const worklet=`class Probe extends AudioWorkletProcessor{
 constructor(o){super();this.e=new WebAssembly.Instance(o.processorOptions.module).exports;this.out=new Float64Array(this.e.memory.buffer);}
 process(_i,o){const [l,r]=o[0];for(let i=0;i<l.length;i++){const n=currentFrame+i,a=Math.sin(n*.037)*4,b=Math.cos(n*.021)*4;const p=this.e.stereo_probe(a,b,1,1)/8;l[i]=this.out[p+8];r[i]=this.out[p+9];}return true;}
}registerProcessor('stereo-probe',Probe);`;
const server=createServer((req,res)=>{if(req.url==='/probe.wasm'){res.writeHead(200,{'Content-Type':'application/wasm'}).end(wasm);}else if(req.url==='/probe.mjs'){res.writeHead(200,{'Content-Type':'text/javascript'}).end(worklet);}else{res.writeHead(200,{'Content-Type':'text/html'}).end('<title>SY1 SIMD probe</title>');}});
server.listen(0,'127.0.0.1');await once(server,'listening');
const dir=mkdtempSync(join(tmpdir(),'sy1-simd-')),port=Number(process.env.SY1_CDP_PORT??19285);
const proc=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage',`--user-data-dir=${dir}`,`--remote-debugging-port=${port}`,`http://127.0.0.1:${server.address().port}/`],{stdio:'ignore'});
let client,timer;try{
 client=new CdpClient(await waitForCdp(port,15000));await client.connect();
 const url=`http://127.0.0.1:${server.address().port}/`;
 const nav=await client.send('Page.navigate',{url});if(nav.errorText)throw Error(`Browser navigation failed: ${nav.errorText}`);
 let ready=false;for(let i=0;i<100;i++){try{if(await client.evaluate(`location.href===${JSON.stringify(url)}&&document.readyState==='complete'`)){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
 if(!ready)throw Error('Browser probe page did not load');
 const result=await Promise.race([client.evaluate(`(async()=>{const m=await WebAssembly.compileStreaming(fetch('/probe.wasm'));const results=[];const sat=x=>x>3?1:x< -3?-1:x*(27+x*x)/(27+9*(x*x));for(const rate of [44100,48000]){const len=16384,c=new OfflineAudioContext(2,len,rate);await c.audioWorklet.addModule('/probe.mjs');const n=new AudioWorkletNode(c,'stereo-probe',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2],processorOptions:{module:m}});let error=false;n.onprocessorerror=()=>{error=true;};n.connect(c.destination);const b=await c.startRendering();let count=0;for(let j=0;j<2;j++){const a=b.getChannelData(j);for(let i=0;i<len;i++){const expected=Math.fround(sat(j===0?Math.sin(i*.037)*4:Math.cos(i*.021)*4));if(!Object.is(a[i],expected))throw Error('PCM mismatch '+rate+' '+j+' '+i+' '+a[i]+' '+expected);count++;}}if(error)throw Error('processorerror');results.push({rate,matchedSamples:count});}return results;})()`),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('AudioWorklet timeout')),30000);})]);
 console.log('PASS: actual WASM SIMD stereo kernel in Chromium OfflineAudioContext/AudioWorklet',JSON.stringify(result));
}finally{clearTimeout(timer);client?.close();proc.kill();server.close();await Promise.race([once(proc,'exit').catch(()=>{}),new Promise(r=>setTimeout(r,1000))]);rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
