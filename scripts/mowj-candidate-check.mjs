// Run against the built candidate in an isolated Chromium profile.
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {CdpClient,waitForCdp,sleep} from './studio-cdp.mjs';
const trackCounts = [1, 4, 8, 16, 32, 64, 100];
const soakSeconds = Number(process.env.SY1_SOAK_SECONDS ?? 0);
const soakTracks = Number(process.env.SY1_SOAK_TRACKS ?? 4);
const requestedRate = Number(process.env.SY1_SAMPLE_RATE ?? 0);
if (!Number.isInteger(soakSeconds) || soakSeconds < 0 || !trackCounts.includes(soakTracks)) {
  throw Error('Provide nonnegative integer SY1_SOAK_SECONDS and a supported SY1_SOAK_TRACKS value');
}
if (![0, 44100, 48000].includes(requestedRate)) throw Error('SY1_SAMPLE_RATE must be 44100 or 48000');
const dir=await mkdtemp(join(tmpdir(),'mowj-candidate-'));
const port=19286;
const logAudio=Boolean(soakSeconds||process.env.SY1_CHROME_AUDIO_LOG);
const chrome=spawn(process.env.SY1_CHROME_BIN||'chromium',[
  '--headless','--autoplay-policy=no-user-gesture-required','--no-sandbox','--disable-dev-shm-usage','--disable-gpu',
  ...(logAudio?['--enable-logging=stderr','--vmodule=audio_output_device=1,audio_output_controller=1']:[]),
  '--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'
],{stdio:['ignore','ignore',logAudio?'pipe':'ignore']});
const fifoError=new Promise((_,reject)=>{
  if(!chrome.stderr)return;
  const lines=createInterface({input:chrome.stderr});
  lines.on('line',line=>{
    console.error(line);
    if(soakSeconds&&/PushPullFIFO.*underflow/i.test(line))reject(Error('Browser audio FIFO underrun: '+line));
  });
});
fifoError.catch(()=>{});
const exited=once(chrome,'exit');
let c,timeout;
try {
  c=new CdpClient(await waitForCdp(port));await c.connect();
  await c.send('Runtime.enable');
  c.on('Runtime.consoleAPICalled',({args})=>{
    if(args[0]?.value==='MOWJ_SOAK')console.log(args[0].value,args[1]?.value);
  });
  await c.send('Page.enable');
  if(requestedRate)await c.send('Page.addScriptToEvaluateOnNewDocument',{source:`
    const BrowserAudioContext=window.AudioContext;
    window.AudioContext=class extends BrowserAudioContext {
      constructor(options) {
        super({...options,sampleRate:${requestedRate}});
        window.mowjTestSampleRate=this.sampleRate;
      }
    };
  `});
  await c.send('Page.navigate',{url:process.argv[2]||'http://127.0.0.1:4178/'});
  for(let i=0;i<200 && !await c.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
  const rows=await Promise.race([c.evaluate(`(async()=>{
    await SY1_STUDIO.ready;
    const engine=SY1_STUDIO.engine;
    SY1_STUDIO.open();
    const click=action=>{
      const button=document.querySelector('[data-st-action="'+action+'"]');
      if(!button||button.disabled)throw Error('Missing Studio action '+action);
      button.click();
    };
    const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    async function waitFor(test, label) {
      for(let attempt=0;attempt<400;attempt++){
        if(test())return;
        const error=document.querySelector('#st-status.is-error');
        if(error)throw Error(error.textContent);
        await delay(50);
      }
      throw Error('Timed out waiting for '+label);
    }
    engine.setBars(1);engine.setBpm(240);
    const track=engine.getTracks()[0];
    track.setEvents([{type:'noteOn',tick:0,midi:60,velocity:.7},{type:'noteOff',tick:240,midi:60}]);
    const initial=engine.exportProject(), rows=[];
    for(const count of ${JSON.stringify(trackCounts)}){
      const tracks=Array.from({length:count},(_,i)=>({...structuredClone(initial.tracks[0]),id:'track-'+(i+1),volume:.5/count,armed:i===0,midiChannel:0}));
      for(const t of tracks)t.regions=t.regions.map(r=>({...r,trackId:t.id,id:t.id+'-'+r.id}));
      const project={...initial,focusedTrackId:tracks[0].id,tracks};
      await engine.loadProject(project);
      const saved=JSON.parse(JSON.stringify(engine.exportProject()));
      await engine.loadProject(saved);
      const restored=engine.exportProject();
      if(restored.tracks.length!==count||restored.tracks.some((t,i)=>t.id!==tracks[i].id||JSON.stringify(t.events)!==JSON.stringify(tracks[i].events)))throw Error('Project round trip failed at '+count);
      const {wav,sampleRate}=await engine.bounceSharedArrangementWav();
      const bytes=new Uint8Array(await wav.arrayBuffer());
      const header=new DataView(bytes.buffer);
      if(header.getUint16(22,true)!==2||header.getUint32(24,true)!==sampleRate||header.getUint16(34,true)!==24||bytes.length!==44+6*sampleRate||!bytes.subarray(44).some(b=>b!==0))throw Error('Invalid shared stereo mix at '+count);
      if(!engine.getTransportSnapshot().loopEnabled)click('toggle-loop');
      click('play');
      await waitFor(()=>engine.getSharedAudioDiagnostics()?.outputPeak>0,count+'-track Studio Play PCM');
      const started=performance.now();
      const {live, frozen}=engine.sharedTransport.graph.report;
      if(live+frozen!==count)throw Error('Live and frozen track accounting mismatch');
      const duration=count===${soakTracks}?Math.max(1,${soakSeconds}):1;
      if(${requestedRate}&&window.mowjTestSampleRate!==${requestedRate})throw Error('Browser AudioContext sample rate mismatch');
      const before=engine.getPlayheadPosition().currentTick;
      if(count===100){
        const stallEnd=performance.now()+350;
        while(performance.now()<stallEnd){}
      }
      await waitFor(()=>engine.getPlayheadPosition().currentTick!==before,'Studio playhead');
      let maxPeak=0,maxRenderLoad=null;
      let diagnostics;
      let nextProgress=60;
      do{
        diagnostics=engine.getSharedAudioDiagnostics();
        if(!engine.isPlaying()||!diagnostics)throw Error('Studio playback interrupted at '+count+' tracks');
        if(diagnostics.frameGaps||diagnostics.overFrames||diagnostics.outputPeak>=1)
          throw Error(JSON.stringify({tracks:count,diagnostics}));
        maxPeak=Math.max(maxPeak,diagnostics.outputPeak);
        if(Number.isFinite(diagnostics.renderLoad))maxRenderLoad=Math.max(maxRenderLoad??0,diagnostics.renderLoad);
        const elapsed=(performance.now()-started)/1000;
        if(elapsed>=nextProgress){
          console.log('MOWJ_SOAK',JSON.stringify({tracks:count,seconds:Math.floor(elapsed),
            peak:maxPeak,maxRenderLoad,frameGaps:diagnostics.frameGaps,overFrames:diagnostics.overFrames}));
          nextProgress+=60;
        }
        await delay(50);
      }while(performance.now()-started<duration*1000);
      click('stop');
      await waitFor(()=>!engine.isPlaying()&&engine.getPlayheadPosition().currentTick===0,'Studio Stop');
      rows.push({tracks:count,live,frozen,wavRate:sampleRate,liveRate:window.mowjTestSampleRate??null,bytes:bytes.length,headlessSeconds:duration,
        peak:maxPeak,maxRenderLoad,quantum:diagnostics.quantum,frameGaps:diagnostics.frameGaps,overFrames:diagnostics.overFrames});
    }
    return rows;
  })()`),fifoError,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Candidate validation timed out')),180000+soakSeconds*1000);})]);
  console.log('PASS Studio track matrix: reload, MIDI retention, compiled WAV and headless browser playback',JSON.stringify(rows));
}finally{
  clearTimeout(timeout);c?.close();chrome.kill();
  if(chrome.exitCode===null && chrome.signalCode===null)await exited;
  try{await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
  catch(error){console.warn('Temporary browser profile cleanup:',error.message);}
}
