import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const dir=await mkdtemp(join(tmpdir(),'mowj-auto-record-')),port=19333;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp,watchdog;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4179/?studio=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 const browserCheck=async()=>{
   await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine;
   const faults=[];window.addEventListener('sy1-studio-take-error',ev=>faults.push(ev.detail));
   const check=(ok,label)=>{if(!ok)throw Error(label+' '+JSON.stringify(faults));};
   const wait=async(fn,label)=>{for(let i=0;i<400;i++){check(!faults.length,label);if(fn())return;await new Promise(r=>setTimeout(r,25));}check(false,'timeout '+label);};
   const delay=ms=>new Promise(r=>setTimeout(r,ms));
   const base=e.exportProject(),first=base.tracks[0],{regions:unused,...track}=first;
   await e.loadProject({...base,bars:8,tracks:[{...track,armed:false,midiChannel:0,freezeMode:'auto',events:[]}],focusedTrackId:first.id});
   e.setBars(8);e.setBpm(120);e.setLoopEnabled(false);
   const id=e.getTracks()[0].id;
   const tab=document.querySelector('[data-st-action="dock-tab"][data-st-dock-tab="mixer"]');
   check(!!tab,'Mixer tab exists');tab.click();
   await wait(()=>!!document.querySelector('#st-mixer input[data-st-range="volume"][data-track-id="'+id+'"]'),'mixer fader');
   const fader=()=>document.querySelector('#st-mixer input[data-st-range="volume"][data-track-id="'+id+'"]');
   const move=value=>{const el=fader();check(!!el,'fader remains mounted');el.value=String(value);el.dispatchEvent(new Event('input',{bubbles:true}));};
   const release=type=>{const el=fader();check(!!el,'fader remains mounted on release');el.dispatchEvent(new Event(type,{bubbles:true}));};
   const start=async label=>{await e.record({midiOnly:true});await wait(()=>e.getTransportSnapshot().recording&&e.getTransportSnapshot().playing&&!!e.sharedTransport,label+' starts');};
   const stop=async label=>{await e.stop();await wait(()=>!e.getTransportSnapshot().recording&&!e.getTransportSnapshot().playing,label+' stops');};
   const selectMode=async mode=>{
     const select=document.querySelector('#st-mixer [data-auto-record-mode]');
     check(!!select,'automation recording mode is exposed in the mixer');
     select.value=mode;select.dispatchEvent(new Event('change',{bubbles:true}));
     await wait(()=>e.getAutomationRecordMode()===mode,'selected automation mode '+mode);
   };
   await selectMode('touch');
   await start('Touch recording');
   move(.4);await delay(160);move(.75);await delay(100);release('pointerup');
   const touchReleaseTick=e.getTransportSnapshot().currentTick;
   check(Math.abs(e.getTrack(id).volume-.75)<.02,'Touch fader updates actual track gain');
   await delay(80);await stop('Touch recording');
   const touch=e.getProjectAutomation()?.[id]?.volume??[];
   check(touch.length>=2,'Touch records both fader positions '+JSON.stringify(touch));
   check(Math.abs(touch[0].value-.4)<.02&&Math.abs(touch[touch.length-1].value-.75)<.02,'Touch values persist '+JSON.stringify(touch));
   check(touch[touch.length-1].tick<=touchReleaseTick+100,'Touch ends at pointer release '+JSON.stringify({touch,touchReleaseTick}));
   await selectMode('latch');
   await start('Latch recording');
   move(.3);await delay(120);release('pointerup');
   const latchReleaseTick=e.getTransportSnapshot().currentTick;
   await delay(360);
   const latchStopTick=e.getTransportSnapshot().currentTick;
   await stop('Latch recording');
   const latch=e.getProjectAutomation()?.[id]?.volume??[];
   const carried=latch.filter(p=>p.tick>latchReleaseTick+20);
   check(carried.length>=1&&carried[carried.length-1].tick>latchReleaseTick+100,
     'Latch carries past pointer release '+JSON.stringify({latch,latchReleaseTick,latchStopTick}));
   check(Math.abs(latch[latch.length-1].value-.3)<.02,'Latch keeps release value '+JSON.stringify(latch));
   await selectMode('touch');
   await start('pointercancel recording');
   move(.55);await delay(100);release('pointercancel');
   await delay(60);await stop('pointercancel recording');
   const canceled=e.getProjectAutomation()?.[id]?.volume??[];
   check(canceled.some(p=>Math.abs(p.value-.55)<.02),'pointercancel commits the final Touch value');
   await selectMode('read');
   await start('Read recording');move(.65);await delay(100);release('pointerup');await stop('Read recording');
   check(JSON.stringify(e.getProjectAutomation()?.[id]?.volume??[])===JSON.stringify(canceled),'Read must not overwrite lanes');
   await selectMode('off');
   return {touchPoints:touch.length,touchReleaseTick,latchPoints:latch.length,latchReleaseTick,latchStopTick,
     latchTailPoints:carried.length,pointerCancelPoints:canceled.length,faults};
 };
 const result=await cdp.evaluate("("+browserCheck.toString()+")()");
 assert.deepEqual(result.faults,[]);
 console.log('PASS shared Touch/Latch recording, actual mixer gestures, pointer cancellation and stop commit',JSON.stringify(result));
}finally{
 clearTimeout(watchdog);
 if(chrome.exitCode===null&&chrome.signalCode===null){
  await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);
  if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();
 }
 await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
