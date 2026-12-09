// Production build: actual editor pointer gestures and rapid real renderer
// preview mutations. All projects are synthetic, in a fresh browser profile.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const name=process.env.BROWSER==='webkit'?'webkit':'chromium';
const type=name==='webkit'?webkit:chromium;
const browser=await type.launch({headless:true});
const url=process.argv[2]??'http://127.0.0.1:4178/?studio=1';
const reports=[];
try{
 for(const viewport of [{width:1280,height:800},{width:1024,height:768}]){
  const context=await browser.newContext({viewport,hasTouch:viewport.width===1024});
  const page=await context.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(String(e)));
  try{
   await page.goto(url);
   await page.waitForFunction(()=>!!window.SY1_STUDIO);
   await page.evaluate(async()=>{
    await SY1_STUDIO.ready;SY1_STUDIO.open();
    window.editorFaults=[];window.addEventListener('sy1-studio-take-error',e=>editorFaults.push(String(e.detail)));
    const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
    await e.loadProject({...p,bars:8,automation:undefined,tracks:[{...first,id:'editor-a',armed:true,regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.5},{type:'noteOff',tick:240,midi:60}]}],focusedTrackId:'editor-a'});
   });
   const edit=page.locator('[data-st-action="mowj-edit-midi"]').filter({visible:true}).first();
   if(await edit.count())await edit.click();
   else await page.locator('#st-tab-pianoroll').click();
   const select=page.locator('#st-pr-lane').filter({visible:true}).first();
   await select.waitFor({state:'visible'});
   const notes=await page.evaluate(()=>JSON.stringify(SY1_STUDIO.engine.exportProject().tracks[0].events));
   await select.selectOption('volume');
   const lane=page.locator('#st-pr-auto-dock [data-auto-body]').filter({visible:true}).first();
   await lane.waitFor({state:'visible'});
   const geometry=await page.evaluate(()=>{
    const grid=document.querySelector('#st-pr-grid').getBoundingClientRect();
    const lane=document.querySelector('#st-pr-auto-dock [data-auto-body]').getBoundingClientRect();
    return {gridLeft:grid.left,gridWidth:grid.width,laneLeft:lane.left,laneWidth:lane.width};
   });
   assert.ok(Math.abs(geometry.gridLeft-geometry.laneLeft)<=2&&Math.abs(geometry.gridWidth-geometry.laneWidth)<=2,'Tick domain mismatch '+JSON.stringify(geometry));
   const rect=await lane.boundingBox();assert.ok(rect&&rect.height>20);
   const x=rect.x+Math.min(150,rect.width*.3),y=rect.y+rect.height*.45;
   await page.mouse.click(x,y);
   await page.waitForFunction(()=>SY1_STUDIO.engine.getProjectAutomation()?.['editor-a']?.volume?.length===1);
   const volume=await page.evaluate(()=>SY1_STUDIO.engine.getProjectAutomation()['editor-a'].volume);
   assert.equal(volume[0].tick%120,0);
   await page.locator('#st-pr-auto-dock [data-auto-undo]').click();
   await page.waitForFunction(()=>!SY1_STUDIO.engine.getProjectAutomation()?.['editor-a']?.volume?.length);
   await page.locator('#st-pr-auto-dock [data-auto-redo]').click();
   await page.waitForFunction(()=>SY1_STUDIO.engine.getProjectAutomation()?.['editor-a']?.volume?.length===1);
   await select.selectOption('pan');
   await page.waitForFunction(()=>document.querySelector('#st-pr-auto-dock [data-auto-body]')?.dataset.autoBody.endsWith(':pan'));
   const pr=await lane.boundingBox();await page.mouse.click(pr.x+Math.min(210,pr.width*.4),pr.y+pr.height*.35);
   await page.waitForFunction(()=>SY1_STUDIO.engine.getProjectAutomation()?.['editor-a']?.pan?.length===1);
   const after=await page.evaluate(()=>({notes:JSON.stringify(SY1_STUDIO.engine.exportProject().tracks[0].events),automation:SY1_STUDIO.engine.getProjectAutomation()}));
   assert.equal(after.notes,notes);assert.deepEqual(after.automation['editor-a'].volume,volume);
   await page.evaluate(async()=>{const e=SY1_STUDIO.engine,p=e.exportProject();await e.loadProject(p);});
   assert.deepEqual(await page.evaluate(()=>SY1_STUDIO.engine.getProjectAutomation()),after.automation);
   await select.selectOption('velocity');
   await page.locator('#st-pr-vel-lane').filter({visible:true}).first().waitFor({state:'visible'});
   assert.equal(await page.locator('#st-pr-auto-dock').count(),0);
   assert.deepEqual(errors,[]);assert.deepEqual(await page.evaluate(()=>window.editorFaults),[]);
   reports.push({viewport,geometry,volume:volume[0],pan:after.automation['editor-a'].pan[0],notesPreserved:true});
  }finally{await context.close();}
 }
 const context=await browser.newContext({viewport:{width:1194,height:834}});
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(String(e)));
 try{
  await page.goto(url);await page.waitForFunction(()=>!!window.SY1_STUDIO);
  await page.evaluate(async()=>{
   await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
   await e.loadProject({...p,bars:8,automation:undefined,tracks:[{...first,id:'drum-a',regions:[],events:[],armed:true}],focusedTrackId:'drum-a'});
   window.previewFaults=[];window.addEventListener('sy1-studio-take-error',e=>previewFaults.push(String(e.detail)));
   const button=document.createElement('button');button.id='preview-test-gesture';button.textContent='Start test preview';
   button.style.cssText='position:fixed;bottom:0;right:0;z-index:2147483647';
   button.onclick=()=>e.startDrumPreview('drum-a');document.body.append(button);
  });
  const trial=[];
  for(const machine of ['rasht','kerman','bushehr','hormoz']){
   await page.evaluate(machine=>SY1_STUDIO.engine.setTrackMachine('drum-a',machine),machine);
   await page.locator('#preview-test-gesture').click();
   await page.waitForFunction(()=>SY1_STUDIO.engine.sharedDrumPreview?.transport?.startDiagnostics?.firstPcmMs!=null,{},{timeout:20000});
   const evidence=await page.evaluate(async(machine)=>{
    const e=SY1_STUDIO.engine,p=e.sharedDrumPreview,old=p.transport;
    const before=JSON.stringify(e.getTrack('drum-a').events);
    const delay=ms=>new Promise(r=>setTimeout(r,ms));
    const wait=async(predicate,label)=>{for(let i=0;i<400;i++){if(previewFaults.length)throw Error(JSON.stringify(previewFaults));if(predicate())return;await delay(50);}throw Error(label);};
    // Dense parameter and pattern edits in the same event turn. No parallel
    // graph creation; one latest snapshot replaces the old preview.
    for(let i=0;i<32;i++){
     e.setTrackParam('drum-a','revMix',(i%9)/10);
     const t=e.getTrack('drum-a'),bank=t.getTrackDrumBank(),pattern=bank.patterns[bank.selected];
     pattern.steps.kick[i%pattern.len]=i%2?1:2;
     t.setTrackDrumBank(bank);
     if(p.transport!==old)throw Error('Synchronous graph rebuild on edit');
    }
    e.setBpm(126);
    await wait(()=>p.transport!==old&&p.transport?.startDiagnostics?.firstPcmMs!=null,'latest preview not ready');
    if(e.sharedDrumPreview!==p||p.transport.currentProject.editableProject.bpm!==126)throw Error('stale preview generation');
    const patch=p.transport.currentProject.tracks[0].nativePatch.patch;
    if(Math.abs(patch.revMix-e.getTrack('drum-a').patch.revMix)>1e-6)throw Error('latest sound not applied');
    if(JSON.stringify(e.getTrack('drum-a').events)!==before)throw Error('preview altered arrangement');
    // Cancel before a queued refresh can publish; await the tracked chain.
    e.setTrackParam('drum-a','revMix',.17);e.stopDrumPreview();
    await e.sharedPreviewStarts;await delay(220);
    if(e.sharedDrumPreview||e.isDrumPreviewEnabled('drum-a'))throw Error('cancelled preview resurrected');
    return {machine,edits:64,bpm:126,arrangementPreserved:true,cancelled:true};
   },machine);trial.push(evidence);
  }
  await page.evaluate(async()=>{
   const e=SY1_STUDIO.engine;e.setRecordingSettings({countIn:false,mode:'overdub'});
   await e.record({patternTrackId:'drum-a',midiOnly:false});
  });
  await page.waitForFunction(()=>SY1_STUDIO.engine.getTransportSnapshot().currentTick>600,{},{timeout:20000});
  await page.evaluate(()=>SY1_STUDIO.engine.pause());
  const take=await page.evaluate(()=>({frames:SY1_STUDIO.engine.getLastLiveTake()?.frames??0,faults:previewFaults,warning:SY1_STUDIO.engine.getTransportSnapshot().liveRecWarning}));
  assert.ok(take.frames>0,'no valid WAV after preview churn');assert.deepEqual(take.faults,[]);assert.deepEqual(errors,[]);
  reports.push({trial,take});
 }finally{await context.close();}
 console.log('PASS professional editor and drum preview stress '+JSON.stringify({browser:name,reports}));
}finally{await browser.close();}
