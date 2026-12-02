// Run against the built candidate in an isolated Chromium profile.
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {CdpClient,waitForCdp,sleep} from './studio-cdp.mjs';
const dir=await mkdtemp(join(tmpdir(),'mowj-candidate-'));
const port=19286;
const chrome=spawn(process.env.SY1_CHROME_BIN||'chromium',[
  '--headless','--autoplay-policy=no-user-gesture-required','--no-sandbox','--disable-dev-shm-usage','--disable-gpu',
  '--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'
],{stdio:'ignore'});
const exited=once(chrome,'exit');
let c,timeout;
try {
  c=new CdpClient(await waitForCdp(port));await c.connect();
  await c.send('Page.enable');
  await c.send('Page.navigate',{url:process.argv[2]||'http://127.0.0.1:4178/'});
  for(let i=0;i<200 && !await c.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
  const rows=await Promise.race([c.evaluate(`(async()=>{
    await SY1_STUDIO.ready;
    const engine=SY1_STUDIO.engine;
    engine.setBars(1);engine.setBpm(240);
    const track=engine.getTracks()[0];
    track.setEvents([{type:'noteOn',tick:0,midi:60,velocity:.7},{type:'noteOff',tick:240,midi:60}]);
    const initial=engine.exportProject(), rows=[];
    for(const count of [1,4,8,16,32,64,100]){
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
      rows.push({tracks:count,rate:sampleRate,bytes:bytes.length});
    }
    SY1_STUDIO.open();
    const click=action=>{
      const button=document.querySelector('[data-st-action="'+action+'"]');
      if(!button||button.disabled)throw Error('Missing Studio action '+action);
      button.click();
    };
    click('toggle-export-menu');
    const status=()=>document.querySelector('#st-status')?.textContent;
    async function waitForStatus(expected){
      await new Promise((resolve,reject)=>{
        const observer=new MutationObserver(check);
        const timer=setTimeout(()=>finish(Error('Timed out waiting for '+expected+'; last status '+status())),15000);
        function finish(error){clearTimeout(timer);observer.disconnect();error?reject(error):resolve();}
        function check(){
          if(status()?.startsWith(expected))finish();
          else if(document.querySelector('#st-status.is-error'))finish(Error(status()));
        }
        observer.observe(document.querySelector('#sy1-studio'),{subtree:true,childList:true,characterData:true});
        check();
      });
    }
    click('audition-shared-mix');
    await waitForStatus('Playing shared mix');
    const until=performance.now()+350;
    while(performance.now()<until){}
    await waitForStatus('Shared mix finished');
    click('audition-shared-mix');
    click('audition-shared-mix');
    await waitForStatus('Shared mix stopped');
    return rows;
  })()`),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Candidate validation timed out')),180000);})]);
  console.log('PASS candidate project reload, MIDI retention and compiled stereo WAV export; 100-track real-time audition across a UI stall and cancellation',JSON.stringify(rows));
}finally{
  clearTimeout(timeout);c?.close();chrome.kill();
  if(chrome.exitCode===null && chrome.signalCode===null)await exited;
  try{await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
  catch(error){console.warn('Temporary browser profile cleanup:',error.message);}
}
