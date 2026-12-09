// A disposable instrumented copy of the actual production renderer, not a
// modified shipping resource. Compare its exact generated PCM with the
// receiving worklet in the same sample domain through an ordinary GainNode.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const {chromium}=createRequire(import.meta.url)(process.env.PW_ROOT);
const [assets,fixture,rateArg,mode]=process.argv.slice(2),rate=Number(rateArg);
assert.ok([44100,48000].includes(rate)&&['steady','churn'].includes(mode));
const start=8193,end=start+rate*3+37;
let worklet=readFileSync(join(assets,'studio-worklet.mjs'),'utf8');
const replace=(from,to)=>{assert.equal(worklet.split(from).length,2,'Unexpected renderer source: '+from);worklet=worklet.replace(from,to);};
worklet="import {RendererSequenceWriter} from './renderer-capture-sequence.mjs';\n"+worklet;
replace("    this.remaining = this.renderFrames;","    this.remaining = this.renderFrames;\n    this.sequenceProbe=new RendererSequenceWriter("+start+","+end+");\n    this.sequenceSent=false;");
replace("    this.renderedEnd = currentFrame + length;",`    this.sequenceProbe.write(outputs[1],left,right);
    if(this.sequenceProbe.complete&&!this.sequenceSent){
      this.sequenceSent=true;
      // Keep ownership until the test reads the completed arrays. Transfer
      // exactly once, and never access the detached PCM after the window.
      const {left:l,right:r,count}=this.sequenceProbe;
      this.port.postMessage({type:'sequencePCM',l,r,count},[l.buffer,r.buffer]);
    }
    this.renderedEnd = currentFrame + length;`);
const sink=`
import {RendererSequenceCapture} from './renderer-capture-sequence.mjs';
class SequenceSink extends AudioWorkletProcessor {
 constructor(){
  super();this.capture=new RendererSequenceCapture(${start},${end});this.sent=false;
  this.previous=null;this.gaps=0;this.firstGap=null;
 }
 process(inputs,outputs){
  const [l,r]=outputs[0];l.fill(0);r.fill(0);
  if(this.sent)return true;
  try{
   if(this.previous!==null&&currentFrame!==this.previous){
    this.gaps++;
    this.firstGap??={expected:this.previous,actual:currentFrame};
   }
   this.previous=currentFrame+l.length;
   this.capture.append(inputs[0],inputs[1]);
   if(this.capture.complete){
    this.sent=true;const {left:l,right:r,count}=this.capture;
    this.port.postMessage({type:'sequencePCM',l,r,count,gaps:this.gaps,firstGap:this.firstGap},[l.buffer,r.buffer]);
   }
  }catch(error){this.sent=true;this.port.postMessage({type:'error',reason:String(error)});}
  return true;
 }
}
registerProcessor('sequence-sink',SequenceSink);
`;
const files=new Map([
 ['/', ['text/html','<!doctype html><button id="start">Start</button>']],
 ['/project.json',['application/json',readFileSync(fixture)]],
 ['/studio-worklet.mjs',['text/javascript',worklet]],
 ['/renderer-capture-sequence.mjs',['text/javascript',readFileSync(new URL('./renderer-capture-sequence.mjs',import.meta.url))]],
 ['/sequence-sink.mjs',['text/javascript',sink]],
]);
for(const name of ['studio.wasm','studio-wasm.mjs','studio-output.mjs','studio-freeze-plan.mjs']){
 files.set('/'+name,[name.endsWith('.wasm')?'application/wasm':'text/javascript',readFileSync(join(assets,name))]);
}
const server=createServer((req,res)=>{const f=files.get(req.url);if(!f){res.writeHead(404).end();return;}res.writeHead(200,{'Content-Type':f[0],'Cache-Control':'no-store'});res.end(f[1]);});
server.listen(0,'127.0.0.1');await once(server,'listening');let browser;
try{
 browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required']});
 const page=await browser.newPage();await page.goto('http://127.0.0.1:'+server.address().port+'/');
 await page.evaluate(async({rate,start,end,mode})=>{
  const project=await(await fetch('/project.json')).json(),module=await WebAssembly.compileStreaming(fetch('/studio.wasm'));
  window.done=new Promise((resolve,reject)=>{
   document.querySelector('#start').addEventListener('click',async()=>{
    const ctx=new AudioContext({sampleRate:rate,latencyHint:'interactive'});
    let timer;const extras=new Set();
    try{
     await ctx.suspend();if(ctx.sampleRate!==rate)throw Error('Wrong rate');
     await Promise.all([ctx.audioWorklet.addModule('/studio-worklet.mjs'),ctx.audioWorklet.addModule('/sequence-sink.mjs')]);
     const source=new AudioWorkletNode(ctx,'sy1-shared-studio-experimental',{
      numberOfInputs:0,numberOfOutputs:2,outputChannelCount:[2,2],
      processorOptions:{module,project,monitor:true,initialTransport:{beat:0,bpm:120,playing:true,loop:true,loopStart:0,loopEnd:4}}
     });
     const receiver=new AudioWorkletNode(ctx,'sequence-sink',{
      numberOfInputs:2,numberOfOutputs:1,outputChannelCount:[2],channelCount:2,channelCountMode:'explicit',channelInterpretation:'discrete'
     });
     const gain=ctx.createGain();gain.gain.value=.5;
     let sourcePcm,receiverPcm,diagnostics=null,changes=0;
     const completion=new Promise((done,fail)=>{
      const check=()=>{if(sourcePcm&&receiverPcm)done();};
      source.onprocessorerror=receiver.onprocessorerror=()=>fail(Error('Processor failure'));
      source.port.onmessage=({data})=>{
       if(data.type==='error')fail(Error(data.reason));
       if(data.type==='sequencePCM'){sourcePcm=data;check();}
       if(data.type==='diagnostics')diagnostics=data;
      };
      receiver.port.onmessage=({data})=>{
       if(data.type==='error')fail(Error(data.reason));
       if(data.type==='sequencePCM'){receiverPcm=data;check();}
      };
     });
     source.connect(gain,0);gain.connect(receiver,0,0);source.connect(receiver,1,1);receiver.connect(ctx.destination);
     await ctx.resume();
     if(mode==='churn')timer=setInterval(()=>{
      const g=ctx.createGain();g.gain.value=0;source.connect(g,0);g.connect(ctx.destination);extras.add(g);changes++;
      if(extras.size>3){const old=extras.values().next().value;source.disconnect(old,0);old.disconnect();extras.delete(old);}
     },45);
     await Promise.race([completion,new Promise((_,fail)=>setTimeout(()=>fail(Error('Capture timeout')),15000))]);
     clearInterval(timer);
     source.port.postMessage({type:'diagnostics'});
     await new Promise(r=>setTimeout(r,100));
     const count=end-start;
     if(sourcePcm.count!==count||receiverPcm.count!==count)throw Error('Incorrect capture window length');
     let maxError=0,peak=0,mismatches=0;
     for(const channel of ['l','r'])for(let i=0;i<count;i++){
      const expected=Math.fround(sourcePcm[channel][i]*.5),actual=receiverPcm[channel][i];
      maxError=Math.max(maxError,Math.abs(expected-actual));peak=Math.max(peak,Math.abs(actual));
      if(!Object.is(expected,actual)&&expected!==actual)mismatches++;
     }
     resolve({rate,mode,start,end,count,peak,maxError,mismatches,changes,receiverClockGaps:receiverPcm.gaps,firstReceiverGap:receiverPcm.firstGap,diagnostics});
    }catch(error){reject(error);}finally{clearInterval(timer);await ctx.close();}
   },{once:true});
  });
 },{rate,start,end,mode});
 await page.locator('#start').click();const result=await page.evaluate(()=>window.done);
 console.log('RENDERER_SEQUENCE_PCM '+JSON.stringify(result));writeFileSync('renderer-sequence.json',JSON.stringify(result,null,2));
 assert.ok(result.peak>1e-6,'Actual DSP PCM must be audible');
 assert.equal(result.mismatches,0);assert.equal(result.maxError,0);
 if(mode==='churn')assert.ok(result.changes>=20,'Insufficient graph mutations');
 // Raw clock anomalies remain explicitly reported; this experiment proves
 // only exact generated/received PCM in the ordinal domain, not real output.
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
