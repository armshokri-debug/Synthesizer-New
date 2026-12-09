// Run the actual UI and shared renderer, including rapid changes while
// preparation is pending. The external watchdog detects a blocked JS thread.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const name=process.env.BROWSER==='webkit'?'webkit':'chromium';
const browser=await (name==='webkit'?webkit:chromium).launch({headless:true});
let watchdog;
try{
 const page=await browser.newPage();
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(process.argv[2]??'http://127.0.0.1:4178/?studio=1');
 await page.waitForFunction(()=>!!window.SY1_STUDIO);
 // Use actual user activation before testing the graph.
 await page.evaluate(()=>{const button=document.createElement('button');button.id='drum-test-start';button.textContent='Start test';button.style.cssText='position:fixed;z-index:999999;top:0;left:0';button.onclick=()=>{SY1_STUDIO.open();window.drumTestActivated=true;};document.body.append(button);});
 await page.locator('#drum-test-start').click();
 const result=await Promise.race([page.evaluate(async()=>{
  await SY1_STUDIO.ready;const e=SY1_STUDIO.engine, faults=[];
  window.addEventListener('sy1-studio-take-error',ev=>faults.push(ev.detail));
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  const check=(ok,msg)=>{if(!ok)throw Error(msg+' '+JSON.stringify(faults));};
  const wait=async(fn,label)=>{for(let i=0;i<500;i++){check(!faults.length,label);if(fn())return;await sleep(20);}throw Error('Timeout '+label);};
  const base=e.exportProject(),first=base.tracks[0];
  await e.loadProject({...base,tracks:[{...first,events:[],regions:[]}],focusedTrackId:first.id});
  const trials=[];
  for(const machine of ['kerman','rasht','bushehr','hormoz']){
   await e.stop();const t=e.getFocusedTrack();e.setTrackMachine(t.id,machine);
   const bank=t.getTrackDrumBank();bank.patterns[bank.selected].steps.kick[0]=2;t.setTrackDrumBank(bank);
   const original=JSON.stringify(t.getRegions(e.getTotalTicks()));
   e.startDrumPreview(t.id);
   const initial=e.sharedDrumPreview;
   check(!!initial,'preview created');
   // Scrub immediately, before async preparation completes.
   for(let i=0;i<40;i++)e.setTrackParam(t.id,'kickLevel',.2+i*.01);
   check(e.sharedDrumPreview===initial,'no reentrant graph rebuild');
   await wait(()=>e.sharedDrumPreview?.ready&&!e.sharedDrumPreview?.dirty&&e.sharedDrumPreview.transport.diagnostics?.outputPeak>0,'latest preview audible');
   const ready=e.sharedDrumPreview,graph=ready.transport.graph;
   for(let i=0;i<40;i++){e.setTrackParam(t.id,'kickTone',i*.02);t.setPan((i%10)/10-.5);}
   check(e.sharedDrumPreview===ready&&ready.transport.graph===graph,'scrub coalesced');
   await wait(()=>e.sharedDrumPreview!==ready&&e.sharedDrumPreview?.ready&&!e.sharedDrumPreview?.dirty&&e.sharedDrumPreview.transport.diagnostics?.outputPeak>0,'edited preview audible');
   const edited=e.sharedDrumPreview;
   e.setBpm(137);
   await wait(()=>e.sharedDrumPreview!==edited&&e.sharedDrumPreview?.ready&&!e.sharedDrumPreview?.dirty,'tempo edit');
   check(e.sharedDrumPreview.transport.currentProject.editableProject.bpm===137,'preview follows tempo');
   check(JSON.stringify(t.getRegions(e.getTotalTicks()))===original,'preview did not write MIDI');
   e.setBpm(121);e.setTrackParam(t.id,'kickLevel',.7);e.stopDrumPreview();await sleep(350);
   check(!e.sharedDrumPreview&&!e.isDrumPreviewEnabled(t.id),'stopped preview cannot resurrect');
   e.startDrumPreview(t.id);e.setTrackMachine(t.id,'tabriz');await sleep(350);
   check(!e.sharedDrumPreview,'machine change cancels stale preview');
   e.setTrackMachine(t.id,machine);e.startDrumPreview(t.id);e.stopDrumPreview();
   await sleep(350);check(!e.sharedDrumPreview,'cancel pending renderer');
   trials.push({machine,edits:80,regionPreserved:true});
  }
  return {trials,faults};
 }),new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('Drum preview main thread watchdog')),120000);})]);
 assert.deepEqual(errors,[]);assert.deepEqual(result.faults,[]);console.log('PASS drum preview edit and lifecycle stress '+JSON.stringify({browser:name,...result}));
}finally{clearTimeout(watchdog);await browser.close();}
