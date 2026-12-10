import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const name=process.env.BROWSER==='webkit'?'webkit':'chromium';
const browser=await (name==='webkit'?webkit:chromium).launch({headless:true});
try{
 const page=await browser.newPage({viewport:{width:1280,height:800}});
 const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.goto('http://127.0.0.1:4178/?studio=1');await page.waitForFunction(()=>!!window.SY1_STUDIO);
 await page.evaluate(async()=>{
   await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
   await e.loadProject({...p,bars:4,automation:undefined,tracks:[{...first,id:'device-edit',armed:true,regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.7},{type:'noteOff',tick:960,midi:60}]}],focusedTrackId:'device-edit'});
   e.setTrackMachine('device-edit','sy1');
   window.deviceFaults=[];window.addEventListener('sy1-studio-take-error',e=>deviceFaults.push(String(e.detail)));
 });
 await page.locator('.mw-edit-tabs [data-st-action="mowj-edit-midi"]').click();
 const select=page.locator('#st-pr-lane').filter({visible:true}).first();
 const before=await page.evaluate(()=>JSON.stringify(SY1_STUDIO.engine.exportProject().tracks[0].events));
 for(const param of ['instrument:cutoff','fx:delayMix','fx:revMix']){
   await select.selectOption(param);
   const lane=page.locator('#st-pr-auto-dock [data-auto-body]');
   await lane.waitFor({state:'visible'});
   const box=await lane.boundingBox();assert.ok(box&&box.height>20);
   await page.mouse.click(box.x+40,box.y+box.height*.65);
   await page.waitForFunction(param=>SY1_STUDIO.engine.getProjectAutomation()?.['device-edit']?.[param]?.length===1,param);
   const box2=await lane.boundingBox();await page.mouse.click(box2.x+160,box2.y+box2.height*.3);
   await page.waitForFunction(param=>SY1_STUDIO.engine.getProjectAutomation()?.['device-edit']?.[param]?.length===2,param);
 }
 const saved=await page.evaluate(()=>SY1_STUDIO.engine.exportProject());
 assert.equal(JSON.stringify(saved.tracks[0].events),before);
 await page.evaluate(async p=>SY1_STUDIO.engine.loadProject(p),saved);
 const prepared=await page.evaluate(()=>SY1_STUDIO.engine.exportSharedPlayback());
 assert.equal(prepared.tracks[0].deviceAutomationVersion,1);
 assert.deepEqual(prepared.tracks[0].automation,saved.automation['device-edit']);
 // The arrangement toolbar is hidden in expanded MIDI mode. Use the
 // persistent Studio navigation button, exactly as a user returns to Arrange.
 await page.locator('.mw-nav [data-st-action="mowj-arrange"]').click();
 await page.locator('#st-arr-automation').selectOption('instrument:cutoff');
 await page.waitForFunction(()=>document.querySelector('#st-arr-auto-dock [data-auto-body]')?.dataset.autoBody==='device-edit:instrument:cutoff');
 assert.equal(await page.locator('#st-arr-auto-dock [data-auto-point]').count(),2);
 await page.locator('#st-arr-automation').selectOption('off');
 await page.locator('#st-play-btn').click();
 await page.waitForFunction(()=>SY1_STUDIO.engine.getTransportSnapshot().playing&&SY1_STUDIO.engine.getTransportSnapshot().currentTick>400,{},{timeout:25000});
 await page.locator('#st-stop-btn').click();
 await page.waitForFunction(()=>!SY1_STUDIO.engine.getTransportSnapshot().playing);
 // Verify both Play and actual recording with device lanes.
 await page.evaluate(()=>SY1_STUDIO.engine.setRecordingSettings({countIn:false,mode:'overdub'}));
 await page.locator('#st-rec-btn').click();
 await page.waitForFunction(()=>SY1_STUDIO.engine.getTransportSnapshot().recording&&SY1_STUDIO.engine.getTransportSnapshot().currentTick>650,{},{timeout:25000});
 await page.locator('#st-stop-btn').click();
 await page.waitForFunction(()=>!SY1_STUDIO.engine.getTransportSnapshot().recording&&!!SY1_STUDIO.engine.getLastLiveTake()?.frames,{},{timeout:25000});
 const evidence=await page.evaluate(()=>({frames:SY1_STUDIO.engine.getLastLiveTake().frames,warning:SY1_STUDIO.engine.getTransportSnapshot().liveRecWarning,automation:SY1_STUDIO.engine.getProjectAutomation(),faults:deviceFaults}));
 assert.ok(evidence.frames>0);assert.equal(evidence.warning,'');assert.deepEqual(evidence.faults,[]);assert.deepEqual(evidence.automation,saved.automation);
 // Offline mix uses the qualified renderer, not the legacy device-lane refusal.
 const bounce=await page.evaluate(async()=>{
   const take=await SY1_STUDIO.engine.bounceSharedArrangementWav();
   return {bytes:take.wav.size,rate:take.sampleRate,duration:take.durationSec};
 });
 assert.ok(bounce.bytes>44&&bounce.duration>1);
 // A cutoff lane cannot be orphaned by a switch to a drum machine.
 const protectedMachine=await page.evaluate(()=>{
   const e=SY1_STUDIO.engine,old=e.getTrack('device-edit').machineId;
   e.setTrackMachine('device-edit','rasht');
   return {old,now:e.getTrack('device-edit').machineId,automation:e.getProjectAutomation(),faults:deviceFaults};
 });
 assert.equal(protectedMachine.now,protectedMachine.old);assert.deepEqual(protectedMachine.automation,saved.automation);assert.equal(protectedMachine.faults.length,1);
 assert.deepEqual(errors,[]);
 console.log('PASS qualified device lanes in Piano Roll and Arrangement, project roundtrip, actual Play/Record, shared WAV and protected instrument change',JSON.stringify({browser:name,frames:evidence.frames,bounce,points:6}));
}finally{await browser.close();}
