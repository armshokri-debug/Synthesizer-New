import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const dir=await mkdtemp(join(tmpdir(),'mowj-focus-')),port=19323;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4178/?studio=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 const result=await cdp.evaluate(`(async()=>{
  await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine;
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  const faults=[];window.addEventListener('sy1-studio-take-error',ev=>faults.push(ev.detail));
  const check=(ok,msg)=>{if(!ok)throw Error(msg+' '+JSON.stringify(faults));};
  const wait=async(p,msg)=>{for(let i=0;i<400;i++){check(!faults.length,msg);if(p())return;await delay(25);}throw Error(msg);};
  const p=e.exportProject(),first=p.tracks[0];
  await e.loadProject({...p,tracks:[{...first,id:'back',armed:false,regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.8},{type:'noteOff',tick:7680,midi:60}]},{...first,id:'input',armed:true,regions:[],events:[]}],focusedTrackId:'input'});
  e.setBars(8);e.setBpm(120);e.setLoopEnabled(false);
  e.setTrackMachine('back','yazd');e.setTrackMachine('input','merv');
  const backing=e.getTrack('back');backing.setParam('delayMix',0);backing.setParam('revMix',0);backing.setParam('chorusMix',0);backing.setParam('aA',.01);backing.setParam('aS',1);backing.setParam('aR',.08);backing.setParam('hold','off');backing.setParam('arpOn','off');
  await e.play();await wait(()=>e.getSharedAudioDiagnostics()?.outputPeak>.0005,'backing sounds');
  const shared=e.sharedTransport,graph=shared.graph;let panic=0;
  const original=shared.panic.bind(shared);shared.panic=()=>{panic++;original();};
  document.dispatchEvent(new KeyboardEvent('keydown',{key:'a',code:'KeyA',bubbles:true}));
  await delay(100);check(e.liveHeldTracksByMidi.size===1,'input key tracked');
  const before=e.getTransportSnapshot().currentTick;
  window.dispatchEvent(new Event('blur'));
  await delay(500);
  check(e.liveHeldTracksByMidi.size===0,'keyboard input released');check(panic===0,'blur must not panic timeline');
  check(e.sharedTransport===shared&&shared.graph===graph,'no replacement graph');
  check(e.getTransportSnapshot().currentTick>before,'clock continues');
  check(e.getSharedAudioDiagnostics()?.outputPeak>.0005,'unrelated sustained note remains audible');
  // A second keydown on the same key must work without waiting for missing keyup.
  document.dispatchEvent(new KeyboardEvent('keydown',{key:'a',code:'KeyA',bubbles:true}));
  await delay(80);check(e.liveHeldTracksByMidi.size===1,'keyboard can retrigger after focus loss');
  document.dispatchEvent(new KeyboardEvent('keyup',{key:'a',code:'KeyA',bubbles:true}));
  await delay(100);check(e.liveHeldTracksByMidi.size===0,'subsequent release');
  const after=e.getSharedAudioDiagnostics();await e.stop();
  return {before,after,panic,faults};
 })()`);
 assert.equal(result.panic,0);assert.deepEqual(result.faults,[]);console.log('PASS browser focus / sustained timeline isolation',JSON.stringify(result));
}finally{if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
