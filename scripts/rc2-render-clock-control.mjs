// Independent clock-label and actual sample-sequence control. No Studio DSP.
// Preserve every observed fault; never use this to excuse a corrupted take.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {writeFile} from 'node:fs/promises';
const {chromium}=createRequire(import.meta.url)(process.env.PW_ROOT);
const rate=Number(process.argv[2]),mode=process.argv[3];
assert.ok([44100,48000].includes(rate)&&['steady','churn'].includes(mode));
const processor=`
class ClockProbe extends AudioWorkletProcessor {
 constructor(options){
  super();this.source=options.processorOptions.source;this.prev=null;
  this.count=0;this.gaps=0;this.badPcm=0;this.received=0;this.lastSample=null;
  this.details=[];this.pcmDetails=[];
  this.port.onmessage=()=>this.port.postMessage({source:this.source,count:this.count,
    gaps:this.gaps,badPcm:this.badPcm,received:this.received,details:this.details,pcmDetails:this.pcmDetails});
 }
 process(inputs,outputs){
  const [l,r]=outputs[0],n=l.length,frame=currentFrame;
  if(this.prev!==null&&frame!==this.prev){
   this.gaps++;
   if(this.details.length<32)this.details.push({expected:this.prev,actual:frame,delta:frame-this.prev,quantum:n,time:currentTime,ordinal:this.count});
  }
  this.prev=frame+n;
  if(this.source){
   for(let i=0;i<n;i++){const sample=(1+(this.count+i)%16384)/32768;l[i]=sample;r[i]=-sample;}
  }else{
   const input=inputs[0]||[],a=input[0],b=input[1];
   for(let i=0;i<n;i++){
    const value=a?.[i]??0,other=b?.[i]??0;
    if(this.lastSample===null&&value===0&&other===0)continue;
    const marker=value*32768-1;
    const expected=this.lastSample===null?marker:(this.lastSample+1)%16384;
    if(!Number.isInteger(marker)||marker<0||marker>=16384||other!==-value||marker!==expected){
     this.badPcm++;
     if(this.pcmDetails.length<32)this.pcmDetails.push({frame:frame+i,expected,marker,left:value,right:other,ordinal:this.count+i});
    }
    this.received++;
    this.lastSample=marker;
   }
   l.fill(0);r.fill(0);
  }
  this.count+=n;return true;
 }
}
registerProcessor('clock-probe',ClockProbe);
`;
const server=createServer((req,res)=>{
 if(req.url==='/probe.js'){res.writeHead(200,{'Content-Type':'text/javascript','Cache-Control':'no-store'});res.end(processor);}
 else{res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><button id="start">Start clock control</button>');}
});
server.listen(0,'127.0.0.1');await once(server,'listening');
let browser;
try{
 browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required']});
 const page=await browser.newPage();
 await page.goto('http://127.0.0.1:'+server.address().port+'/');
 await page.evaluate(({rate,mode})=>{
  window.probeDone=new Promise((resolve,reject)=>{
   document.querySelector('#start').addEventListener('click',async()=>{
    const ctx=new AudioContext({sampleRate:rate,latencyHint:'interactive'});
    const branches=new Set();
    let interval;
    try{
     await ctx.resume();if(ctx.sampleRate!==rate)throw Error('sample rate mismatch');
     await ctx.audioWorklet.addModule('/probe.js');
     const source=new AudioWorkletNode(ctx,'clock-probe',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2],processorOptions:{source:true}});
     const sink=new AudioWorkletNode(ctx,'clock-probe',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[2],channelCount:2,channelCountMode:'explicit',processorOptions:{source:false}});
     const processorFailure=new Promise((_,reject)=>{source.onprocessorerror=sink.onprocessorerror=()=>reject(Error('processor failure'));});
     source.connect(sink);sink.connect(ctx.destination);
     let changes=0;
     if(mode==='churn')interval=setInterval(()=>{
      const g=ctx.createGain();g.gain.value=0;source.connect(g);g.connect(ctx.destination);
      branches.add(g);changes++;
      if(branches.size>3){const old=branches.values().next().value;source.disconnect(old);old.disconnect();branches.delete(old);}
     },75);
     await Promise.race([new Promise(r=>setTimeout(r,20000)),processorFailure]);
     clearInterval(interval);
     const snapshot=node=>new Promise((resolve,reject)=>{
      const t=setTimeout(()=>reject(Error('missing probe receipt')),5000);
      node.port.onmessage=({data})=>{clearTimeout(t);resolve(data);};node.port.postMessage('report');
     });
     const [generated,captured]=await Promise.race([Promise.all([snapshot(source),snapshot(sink)]),processorFailure]);
     resolve({rate,mode,changes,baseLatency:ctx.baseLatency,outputLatency:ctx.outputLatency,generated,captured});
    }catch(error){reject(error);}finally{
     clearInterval(interval);await ctx.close();
    }
   },{once:true});
  });
 },{rate,mode});
 await page.locator('#start').click();
 const result=await page.evaluate(()=>window.probeDone);
 console.log('CLOCK_PCM_CONTROL '+JSON.stringify(result));
 await writeFile('clock-control.json',JSON.stringify(result,null,2));
 assert.ok(result.generated.count>=rate*15&&result.captured.received>=rate*15,'Insufficient actual rendered sample coverage');
 if(mode==='churn')assert.ok(result.changes>=100,'Graph mutation workload incomplete');
 assert.equal(result.generated.gaps+result.captured.gaps,0,'AudioWorklet clock discontinuity');
 assert.equal(result.captured.badPcm,0,'Actual input PCM sequence discontinuity');
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
