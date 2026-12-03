// Independent Chromium virtual-output startup experiment. Each invocation has a fresh browser profile.
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { waitForCdp,CdpClient,sleep } from '../../scripts/studio-cdp.mjs';
const assets=process.argv[2]??'public/shared-studio',fixture=process.argv[3];
const [kind,order,rateArg,mode='cold']=process.argv.slice(4);
const isolated=process.env.SY1_ISOLATED==='1';
if(!['cold','warm'].includes(mode)||kind==='control'&&mode==='warm')throw Error('Invalid startup mode');
const rate=Number(rateArg);
if(!['control','studio','live1','live4'].includes(kind)||!['early','prepared'].includes(order)||![44100,48000].includes(rate))throw Error('Usage: startup-compare.mjs assets fixture control|live1|live4|studio early|prepared 44100|48000');
if(!fixture)throw Error('Usage: browser-smoke.mjs <WASM directory> <V12 payload JSON>');
const files=new Map([['/', ['text/html',Buffer.from('<!doctype html><title>SY-1 validation</title>')]],['/project.json',['application/json',readFileSync(fixture)]]]);
for(const name of ['studio.wasm','studio-worklet.mjs','studio-output.mjs','studio-wasm.mjs','studio-offline.mjs','studio-node.mjs','studio-pager.mjs','studio-freeze-plan.mjs','studio-freeze-worker.mjs'])files.set('/'+name,[name.endsWith('.wasm')?'application/wasm':'text/javascript',readFileSync(join(assets,name))]);
if(isolated)for(const mode of ['prepare','attach']){
 const name='studio-shared-'+mode+'.wasm';
 files.set('/'+name,['application/wasm',readFileSync(join(assets,name))]);
}
files.set('/startup-control.mjs',['text/javascript',Buffer.from(`
class StartupControl extends AudioWorkletProcessor {
 constructor(){super();this.previous=null;this.frames=0;this.gaps=0;this.firstExpected=null;this.firstActual=null;this.firstGapTime=null;this.port.onmessage=()=>this.port.postMessage({frames:this.frames,gaps:this.gaps,firstExpected:this.firstExpected,firstActual:this.firstActual,firstGapTime:this.firstGapTime});}
 process(_,outputs){const [l,r]=outputs[0];if(this.previous!==null&&currentFrame!==this.previous){if(!this.gaps){this.firstExpected=this.previous;this.firstActual=currentFrame;this.firstGapTime=Date.now();}this.gaps++;}this.previous=currentFrame+l.length;this.frames+=l.length;l.fill(.01);r.fill(.01);return true;}
}
registerProcessor('startup-control',StartupControl);
`)]);
const isolationHeaders=isolated?{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}:{};
const server=createServer((req,res)=>{const f=files.get(req.url);if(!f){res.writeHead(404).end();return;}res.writeHead(200,{'Content-Type':f[0],'Cache-Control':'no-store',...isolationHeaders}).end(f[1]);});
server.listen(0,'127.0.0.1');await once(server,'listening');
const dir=mkdtempSync(join(tmpdir(),'sy1-shared-browser-')),port=Number(process.env.SY1_CDP_PORT??19284);
const origin = 'http://127.0.0.1:' + server.address().port;
const proc=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--autoplay-policy=no-user-gesture-required','--no-sandbox','--disable-dev-shm-usage',`--user-data-dir=${dir}`,`--remote-debugging-port=${port}`,'--no-first-run','about:blank'],{stdio:['ignore','ignore','inherit']});
const stopped=new Promise((resolve,reject)=>{proc.once('close',(code,signal)=>resolve({code,signal}));proc.once('error',reject);});
const unexpectedExit=stopped.then(status=>{throw Error('Chromium exited: '+JSON.stringify(status));});
let client;let watchdog;
try{
 const url=await Promise.race([waitForCdp(port,15000),unexpectedExit]);client=new CdpClient(url);await client.connect();
 await client.send('Page.enable');
 const navigation = await client.send('Page.navigate', {url: origin + '/'});
 if (navigation.errorText) throw Error('Chromium fixture navigation: ' + navigation.errorText);
 const ready = `location.origin === ${JSON.stringify(origin)} && document.readyState === 'complete'`;
 for (let attempt = 0; attempt < 100 && !await client.evaluate(ready); attempt++) await sleep(50);
 if (!await client.evaluate(ready)) throw Error('Chromium fixture page did not load at ' + origin);

 const result=await Promise.race([client.evaluate(`(async()=>{
  const kind=${JSON.stringify(kind)},order=${JSON.stringify(order)},rate=${rate},mode=${JSON.stringify(mode)};
  const context=new AudioContext({sampleRate:rate,sinkId:{type:'none'},latencyHint:'interactive'});
  let session,graph,control,clock,diagnostics,failure,controlStats,setup,pageChanges=0;
  const phases=[];
  const phase=label=>phases.push({label,epochMs:Date.now(),contextFrame:Math.round(context.currentTime*rate)});
  let audible=false;
  const report=()=>({kind,order,rate,mode,isolated:crossOriginIsolated,contextState:context.state,baseLatency:context.baseLatency,outputLatency:context.outputLatency??null,controlStats,clock,diagnostics,pageChanges,audible,setup,phases});
  try {
    if(crossOriginIsolated!==${isolated})throw Error('Incorrect isolation for startup comparison');
    await context.suspend();
    if(context.sampleRate!==rate)throw Error('Requested rate mismatch');
    if(order==='early')await context.resume();
    phase('contextPrepared');
    if(kind==='control'){
      await context.audioWorklet.addModule('/startup-control.mjs');
      control=new AudioWorkletNode(context,'startup-control',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2]});
      control.onprocessorerror=()=>{failure='Control processor error';};
      control.port.onmessage=({data})=>controlStats=data;
      if(order==='prepared')await context.resume();
      phase('controlBeforeConnect');
      control.connect(context.destination);
      phase('controlConnected');
    }else{
      const {createScalableStudioSession}=await import('/studio-node.mjs');
      const fixture=await(await fetch('/project.json')).json();
      const bpm=240,frames=5*rate,template=fixture.tracks[0];
      const events=Array.from({length:20},(_,beat)=>[
        {type:'noteOn',tick:beat*480,midi:60,velocity:.5},
        {type:'noteOff',tick:beat*480+450,midi:60}
      ]).flat();
      const paged=kind==='studio', count=paged?100:kind==='live1'?1:4;
      const tracks=Array.from({length:count},(_,i)=>({...template,trackId:'startup-'+i,midiChannel:0,volume:paged?(i<4?0:.006):.15,events:paged&&i<4?[]:events}));
      const project={...fixture,editableProject:{...fixture.editableProject,bars:5,bpm,tracks:[]},focusedTrackIndex:0,tracks};
      session=await createScalableStudioSession(context,'/',{allowRunning:order==='early',prepareTables:mode==='warm',sharedPreparation:crossOriginIsolated});
      const initial={beat:0,bpm,playing:false,endBeat:20};
      phase('sessionLoaded');
      graph=await session.prepare(project,bpm,frames,{paged:true},{initialTransport:initial,monitor:true,profileStartup:true});
      phase('nodeCreated');
      graph.onError(error=>failure=error);
      graph.node.port.addEventListener('message',({data})=>{
        if(data.type==='clock')clock=data;
        if(data.type==='diagnostics')diagnostics=data;
        if(data.type==='pagePosition')pageChanges++;
      });
      if(order==='prepared')await context.resume();
      setup=await graph.ready;
      phase('nodeReady');
      if(!Array.isArray(setup)||setup.at(-1)?.label!=='ready')throw Error('Missing setup phase evidence');
      if(setup.some(x=>x.label==='sharedGraphAttached')!==crossOriginIsolated||
          setup.some(x=>x.label==='tablesInstalled')!==(!crossOriginIsolated&&mode==='warm'))
        throw Error('Wrong startup preparation path');
      if(paged?(graph.report.frozen!==96||!graph.report.paged||graph.report.bytes<=128*1024*1024):graph.report.frozen!==0)throw Error('Not the expected fixture');
      phase('studioBeforeConnect');
      graph.node.connect(context.destination);
      phase('studioConnected');
      graph.node.port.postMessage(await graph.preparePosition({type:'transport',...initial,playing:true}));
      phase('playSent');
    }
    const start=performance.now();
    for(let i=0;i<240;i++){
      if(failure)throw Error(failure);
      if(control)control.port.postMessage('stats');
      else {graph.node.port.postMessage({type:'clock'});graph.node.port.postMessage({type:'diagnostics'});}
      await new Promise(resolve=>setTimeout(resolve,25));
      audible=audible||!!(diagnostics?.outputPeak>0);
      // Keep observing the scenario after a discontinuity so the complete
      // two-second window and setup evidence are retained. The final gate
      // still fails on any discontinuity or clipping; no counter is reset.
      if(performance.now()-start>=2000&&(control?controlStats?.frames>=rate:clock?.beat>=5.5&&(kind!=='studio'||pageChanges>=4)&&audible)){
        const reason=controlStats?.gaps||diagnostics?.frameGaps?'Worklet frame discontinuity':diagnostics?.overFrames?'Studio clipping':null;
        return {...report(),ok:!reason,reason};
      }
    }
    throw Error('Startup experiment timed out');
  }catch(error){return {...report(),ok:false,reason:String(error?.message??error)};}
  finally{control?.port.close();control?.disconnect();session?.dispose();await context.close();}
 })()`),unexpectedExit,new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('Startup experiment timeout')),90000);})]);
 console.log(result.ok?'PASS startup functional control':'FAIL startup functional control',JSON.stringify(result));
 if(!result.ok)process.exitCode=1;

}finally{
 clearTimeout(watchdog);
 const delay=ms=>new Promise(resolve=>{const timer=setTimeout(resolve,ms);timer.unref();});
 try {
  if(client && proc.exitCode===null && proc.signalCode===null){
   await Promise.race([client.send('Browser.close'),stopped,delay(1500)]);
  }
  if(proc.exitCode===null && proc.signalCode===null){
   await Promise.race([stopped,delay(1500)]);
   if(proc.exitCode===null && proc.signalCode===null)proc.kill('SIGKILL');
  }
  await stopped;
 }catch(error){console.warn('Chromium shutdown:',error.message);}
 finally{client?.close();server.close();}
 try{await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
 catch(error){console.warn('Temporary Chromium profile cleanup:',error.message);}
}
