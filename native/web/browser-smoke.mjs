// Real Chromium OfflineAudioContext + AudioWorklet + actual compiled WASM.
// No mock DSP. Offline PCM equivalence is not deadline/real-device acceptance.
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { waitForCdp,CdpClient,sleep } from '../../scripts/studio-cdp.mjs';
const assets=process.argv[2]??'public/shared-studio',fixture=process.argv[3];
const distinctStems=process.env.SY1_DISTINCT_STEMS==='1';
const isolated=process.env.SY1_ISOLATED==='1';
if(!fixture)throw Error('Usage: browser-smoke.mjs <WASM directory> <V12 payload JSON>');
const files=new Map([['/', ['text/html',Buffer.from('<!doctype html><title>SY-1 validation</title>')]],['/project.json',['application/json',readFileSync(fixture)]]]);
for(const name of ['studio.wasm','studio-worklet.mjs','studio-output.mjs','studio-wasm.mjs','studio-offline.mjs','studio-node.mjs','studio-pager.mjs','studio-freeze-plan.mjs','studio-freeze-worker.mjs'])files.set('/'+name,[name.endsWith('.wasm')?'application/wasm':'text/javascript',readFileSync(join(assets,name))]);
if(isolated)for(const mode of ['prepare','attach']){
 const name='studio-shared-'+mode+'.wasm';
 files.set('/'+name,['application/wasm',readFileSync(join(assets,name))]);
}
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
 const {createStudioWasm}=await import('/studio-wasm.mjs');
 const {renderSharedArrangement}=await import('/studio-offline.mjs');
 const module=await WebAssembly.compileStreaming(fetch('/studio.wasm'));
 const project=await (await fetch('/project.json')).json();
 const results=[];
 for(const rate of [44100,48000]){
  const length=32768,transport={beat:0,bpm:127,playing:true,loop:true,loopStart:0,loopEnd:.5};
  const rendered=await renderSharedArrangement(project,rate,length,transport,'/');const e=createStudioWasm(module,rate,project);
  if(!e.transport(0,127,true,true,0,.5))throw Error('reference transport rejected');
  const l=new Float32Array(length),r=new Float32Array(length);
  for(let i=0;i<length;i+=128)if(!e.renderClocked(l,r,i,128,false))throw Error('reference render failed');
  let peak=0,maxError=0;
  for(let c=0;c<2;c++){const a=rendered.getChannelData(c),b=c?r:l;for(let i=0;i<length;i++){if(!Number.isFinite(a[i])||!Number.isFinite(b[i]))throw Error('non-finite PCM');peak=Math.max(peak,Math.abs(a[i]));maxError=Math.max(maxError,Math.abs(a[i]-b[i]));}}
  e.dispose();
  if(peak<1e-6||maxError>1e-7)throw Error(JSON.stringify({rate,peak,maxError}));

  // Non-quantum-aligned commands must split the actual DSP render at their sample.
  const commandProject=structuredClone(project);
  for(const track of commandProject.tracks)track.events=[];
  const target=0;
  commandProject.focusedTrackIndex=1;
  commandProject.tracks[1].mute=true;
  commandProject.tracks[0].mute=false;
  commandProject.tracks[0].volume=.5;
  for(const track of commandProject.tracks)track.solo=false;
  const context=new OfflineAudioContext(2,8192,rate);
  await context.audioWorklet.addModule('/studio-worklet.mjs');
  const node=new AudioWorkletNode(context,'sy1-shared-studio-experimental',{
    numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2],
    processorOptions:{module,project:commandProject,renderFrames:8192}
  });
  const applied=new Map();
  let markReady, markQueued;
  const ready=new Promise(resolve=>{markReady=resolve;});
  const queued=new Promise(resolve=>{markQueued=resolve;});
  const completion=new Promise((resolve,reject)=>{
    node.onprocessorerror=()=>reject(Error('Scheduled worklet processor failed'));
    node.port.onmessage=({data})=>{
      if(data.type==='error')reject(Error(data.reason));
      else if(data.type==='rendered')resolve();
      else if(data.type==='ready')markReady();
      else if(data.type==='clock')markQueued();
      else if(data.type==='midiApplied'||data.type==='transportApplied'||data.type==='mixerApplied'||data.type==='parameterApplied')applied.set(data.id,data);
    };
  });
  const start=1027,note=start+23,stop=start+2191,bpm=120,endBeat=(stop-start)*bpm/(60*rate);
  const mixFrame=note+129;
  const parameterFrame=mixFrame+11;
  node.connect(context.destination);
  const paused=context.suspend(256/rate);
  const renderedCommands=Promise.all([context.startRendering(),completion]);
  await Promise.race([Promise.all([paused,ready]),renderedCommands]);
  node.port.postMessage({type:'transport',id:1,frame:start,beat:0,bpm,playing:true,endBeat});
  node.port.postMessage({type:'midi',id:2,frame:note,status:144,a:64,b:100,ui:true,track:target});
  node.port.postMessage({type:'midi',id:3,frame:note+601,status:128,a:64,b:0,ui:true,track:target});
  node.port.postMessage({type:'midi',id:4,frame:stop+41,status:176,a:123,b:0,ui:true,track:target});
  node.port.postMessage({type:'mixer',id:5,frame:mixFrame,payload:{
    format:'sy1-native-studio-mixer',version:1,projectId:commandProject.editableProject.id,
    tracks:commandProject.tracks.map(t=>({...t,volume:t.volume*.8})),masterTrimDb:commandProject.masterTrimDb
  }});
  node.port.postMessage({type:'parameter',id:6,frame:parameterFrame,track:target,key:'volume',value:.2});
  node.port.postMessage({type:'clock'});
  await Promise.race([queued,renderedCommands]);
  await context.resume();
  const [commandAudio]=await renderedCommands;
  node.port.close();
  node.disconnect();
  const expected=[
    [1,'transportApplied',start,0],
    [2,'midiApplied',note,(note-start)*bpm/(60*rate)],
    [3,'midiApplied',note+601,(note+601-start)*bpm/(60*rate)],
    [4,'midiApplied',stop+41,endBeat]
  ];
  for(const [id,type,frame,beat] of expected){
    const actual=applied.get(id);
    if(actual?.type!==type||actual.frame!==frame||Math.abs(actual.beat-beat)>1e-12||actual.cycle!==0)
      throw Error(JSON.stringify({rate,id,type,frame,beat,actual}));
  }
  const channel=commandAudio.getChannelData(0);
  if(applied.get(5)?.type!=='mixerApplied'||applied.get(5).frame!==mixFrame)
    throw Error('Mixer automation missed the requested sample: '+JSON.stringify(applied.get(5)));
  if(applied.get(6)?.type!=='parameterApplied'||applied.get(6).frame!==parameterFrame)
    throw Error('Instrument automation missed the requested sample: '+JSON.stringify(applied.get(6)));
  if(channel.subarray(0,note).some(x=>x!==0)||!channel.subarray(note,stop).some(x=>Math.abs(x)>1e-5))
    throw Error('Targeted MIDI did not render in the scheduled window');
  results.push({rate,length,peak,maxError,transportFrame:start,midiFrame:note,mixerFrame:mixFrame,parameterFrame,endBeat});
 }
 return results;
 })()`),unexpectedExit,new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('Offline browser test timeout')),60000);})]);
 console.log('PASS: real WASM + Chromium AudioWorklet offline PCM equivalence',JSON.stringify(result));
 clearTimeout(watchdog);
 const streaming=await Promise.race([client.evaluate(`(async()=>{
   const {createScalableStudioSession}=await import('/studio-node.mjs');
   if(crossOriginIsolated!==${isolated})throw Error('Incorrect browser isolation mode');
   const fixture=await (await fetch('/project.json')).json();
   const reports=[];
   for (const rate of [44100,48000]) {
     const bars=5,bpm=240,frames=5*rate;
     const template=fixture.tracks[0];
     const events=Array.from({length:20},(_,beat)=>[
       {type:'noteOn', tick:beat*480, midi:60, velocity:.5},
       {type:'noteOff',tick:beat*480+450,midi:60}
     ]).flat();
     const tracks=Array.from({length:100},(_,i)=>({...template,trackId:'page-test-'+i,midiChannel:0,
       volume:i<4?0:.006,events:i<4?[]:${distinctStems}
         ?events.map(e=>e.type==='noteOn'?{...e,velocity:(i+20)/127}:e):events}));
     const project={...fixture,editableProject:{...fixture.editableProject,bars,bpm,tracks:[]},
       focusedTrackIndex:0,tracks};
     const context=new AudioContext({sampleRate:rate,sinkId:{type:'none'}});
     let session, graph, failure;
     try {
       await context.resume();
       session=await createScalableStudioSession(context,'/',{allowRunning:true,sharedPreparation:crossOriginIsolated});
       const initial={beat:0,bpm,playing:false,endBeat:20};
       graph=await session.prepare(project,bpm,frames,{paged:true},{initialTransport:initial,monitor:true,profileStartup:true});
       graph.onError(error=>failure=error);
       graph.node.connect(context.destination);
       const setup=await graph.ready;
       if(setup.some(item=>item.label==='sharedGraphAttached')!==crossOriginIsolated||
           crossOriginIsolated&&setup.some(item=>item.label==='nativeInit'))
         throw Error('Incorrect renderer ownership path');
       if (graph.report.frozen!==96||!graph.report.paged||graph.report.bytes<=128*1024*1024||
           graph.report.rendered!== (${distinctStems}?96:1))
         throw Error('Fixture did not require a disk freeze');
       let clock, diagnostics, pageChanges=0;
       graph.node.port.addEventListener('message', ({data})=>{
         if(data.type==='clock') clock=data;
         if(data.type==='diagnostics') diagnostics=data;
         if(data.type==='pagePosition') pageChanges++;
       });
       const verify=async(test)=>{
         for(let poll=0;poll<120;poll++){
           if(failure) throw Error(failure);
           graph.node.port.postMessage({type:'clock'});
           graph.node.port.postMessage({type:'diagnostics'});
           await new Promise(resolve=>setTimeout(resolve,25));
           if(test())return;
         }
         throw Error('Timed out waiting for streaming DSP '+JSON.stringify({clock,diagnostics,pageChanges}));
       };
       const send=async(position)=>graph.node.port.postMessage(await graph.preparePosition({type:'transport',...initial,...position}));
       await send({playing:true});
       await verify(()=>clock?.beat>5.5&&pageChanges>=4&&diagnostics?.outputPeak>0);
       await send({beat:17.1,playing:true,loop:true,loopStart:15,loopEnd:18});
       await verify(()=>clock?.cycle>=2&&clock.beat>=15&&clock.beat<18&&diagnostics?.outputPeak>0);
       await send({beat:3.1,playing:true});
       await verify(()=>clock?.beat>5&&clock.beat<9&&diagnostics?.outputPeak>0);
       if(crossOriginIsolated&&diagnostics.sharedPageCommits<=8)
         throw Error('Shared Worker did not publish seek and refill pages');
       reports.push({rate,tracks:100,bytes:graph.report.bytes,renderedStems:graph.report.rendered,pageChanges,
         sharedPageCommits:diagnostics.sharedPageCommits,frameGaps:diagnostics.frameGaps});
     } finally {
       session?.dispose();
       await context.close();
     }
   }
   return reports;
 })()`),unexpectedExit,new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('Paged browser test timeout')),distinctStems?300000:60000);})]);
 console.log('PASS: real-clock Chromium AudioWorklet, 100 tracks in OPFS freeze mode, page prefetch, seeks and loop wraps (virtual output)',JSON.stringify(streaming));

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
