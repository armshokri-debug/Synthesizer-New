import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const shared=process.argv.includes('--shared');
const dir=await mkdtemp(join(tmpdir(),'mowj-auto-live-')),port=19332;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4179/?studio=1&mixerProfile=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 const result=await cdp.evaluate(`(async()=>{
  await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine;
  const faults=[];window.addEventListener('sy1-studio-take-error',ev=>faults.push(ev.detail));
  const wait=async(fn,label)=>{for(let i=0;i<400;i++){if(faults.length)throw Error(label+' '+JSON.stringify(faults));if(fn())return;await new Promise(r=>setTimeout(r,25));}throw Error('timeout '+label);};
  const check=(ok,label)=>{if(!ok)throw Error(label);};
  const base=e.exportProject(),first=base.tracks[0];
  // Repeat the same phrase in every bar; a late silent quarter cannot
  // prove or disprove a rising envelope. Explicit regions are authoritative
  // over legacy events, so omit regions when testing legacy event import.
  const phrase=Array.from({length:8},(_,bar)=>[
    {type:'noteOn',tick:bar*1920,midi:60,velocity:.8},
    {type:'noteOff',tick:bar*1920+1530,midi:60}
  ]).flat();
  const {regions:unusedRegions,...legacyTrack}=first;
  await e.loadProject({...base,bars:8,tracks:[{...legacyTrack,armed:false,midiChannel:0,freezeMode:'auto',events:phrase}],focusedTrackId:first.id});
  e.setBars(8);e.setBpm(120);e.setLoopEnabled(false);e.setTrackVolume(first.id,1);
  const id=e.getTracks()[0].id,total=e.getTotalTicks();
  // A stochastic pad (drift, unison, chorus and reverb) is not an
  // equivalence reference. Use a single dry sine with fixed envelope.
  e.setTrackMachine(id,'sy1');
  for(const [key,value] of Object.entries({
    osc1Wave:'sine',osc1Oct:0,osc2Wave:'sine',osc2Oct:0,osc2Detune:0,oscMix:0,
    sub:0,noise:0,unison:1,uniDetune:0,uniWidth:0,drift:0,cutoff:12000,res:.7,
    envAmt:0,filterDrive:0,aA:.01,aD:.05,aS:1,aR:.05,velSens:0,
    lfoDepth:0,drive:0,delayMix:0,revMix:0,chorusMix:0,arpOn:'off',hold:'off',glide:0,
    polyMode:'poly'
  }))e.setTrackParam(id,key,value);
  e.setTrackPan(id,0);

  const current=e.exportProject();
  const start=async(label)=>{
    await e.play();
    await wait(()=>e.getTransportSnapshot().playing&&e.sharedTransport?.alignedPCM,label+' aligned PCM');
    const t=e.sharedTransport,a=t.alignedPCM;
    check(!a.gap&&a.frame===t.startFrame,label+' sample continuity');
    check(a.left.length===8192&&a.right.length===8192,label+' sample count');
    const out={left:Array.from(a.left),right:Array.from(a.right),rate:a.rate,live:t.graph.report.live,frozen:t.graph.report.frozen};
    await e.stop();
    await wait(()=>!e.getTransportSnapshot().playing,label+' stop');
    return out;
  };
  const reference=await start('reference');
  check(reference.left.some(x=>Math.abs(x)>.001),'reference audible');
  const lanes={volume:[{tick:0,value:.2,curve:'linear'},{tick:240,value:.8,curve:'stepped'}],
    pan:[{tick:0,value:0,curve:'stepped'}]};
  e.replaceProjectAutomation({[id]:lanes},e.projectSession.getGeneration());
  const persisted=e.exportProject();
  const before=JSON.stringify(persisted.automation);
  const automated=await start('automation');
  const compare=(audio,reference,label)=>{
    check(audio.rate===reference.rate,label+' rate');
    let max=0,sum=0;
    for(const ch of ['left','right'])for(let i=0;i<audio[ch].length;i++){
      const gain=.2+.6*Math.min(1,i*960/(audio.rate*240));
      const error=Math.abs(audio[ch][i]-reference[ch][i]*gain);
      max=Math.max(max,error);sum+=reference[ch][i]**2;
    }
    check(sum>1&&max<2e-6,label+' analytical PCM mismatch '+max);
    return max;
  };
  const liveError=compare(automated,reference,'live');
  check(JSON.stringify(e.exportProject().automation)===before,'play mutated persisted automation');
  await e.loadProject(persisted);
  const restored=await start('restore');
  const restoreError=compare(restored,reference,'restore');
  // Force a pre-fader frozen track using the same editable fixture, with no
  // MIDI routing or arm. The automation must be applied only by the mixer.
  await e.loadProject({...persisted,tracks:persisted.tracks.map(t=>({...t,freezeMode:'frozen',armed:false,midiChannel:0}))});
  const frozen=await start('freeze');
  check(frozen.frozen===1&&frozen.live===0,'expected frozen graph');
  const freezeError=compare(frozen,reference,'freeze');
  await e.loadProject(persisted);
  const unfrozen=await start('unfreeze');
  const unfreezeError=compare(unfrozen,reference,'unfreeze');
  await e.record({midiOnly:true});
  await wait(()=>e.getTransportSnapshot().recording&&e.getTransportSnapshot().playing,'non-automation shared record');
  await e.stop();
  await wait(()=>!e.getTransportSnapshot().recording&&!e.getTransportSnapshot().playing,'non-automation shared record stop');
  return {liveError,restoreError,freezeError,unfreezeError,faults,recordModeOffRecordAllowed:true,rate:reference.rate};
 })()`);
 assert.deepEqual(result.faults,[]);
 console.log('PASS shared live sample-aligned automation, restore and freeze/unfreeze',JSON.stringify(result));
}finally{if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
