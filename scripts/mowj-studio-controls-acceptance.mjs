// Real trusted touch acceptance, not direct engine invocation of the actions
// being checked. Fixtures and read-only state assertions use the Studio API.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
const {chromium,webkit,devices}=createRequire(import.meta.url)(process.env.PW_ROOT);
const browserName=process.env.BROWSER==='webkit'?'webkit':'chromium';
const type=browserName==='webkit'?webkit:chromium;
const base=process.argv[2]??'http://127.0.0.1:4178/';
const panel=await readFile(new URL('../src/ui/studio-panel.ts',import.meta.url),'utf8');
const inventory=[...new Set([...panel.matchAll(/case "([^"]+)":/g)].map(m=>m[1]))].sort();
const daw=await readFile(new URL('../src/engine/daw.ts',import.meta.url),'utf8');
const recorder=await readFile(new URL('../public/sy1-recorder-worklet.js',import.meta.url),'utf8');
assert.equal(recorder.trim(),daw.match(/const RECORDER_SRC = \x60\n([\s\S]*?)\n\x60;/)[1].trim(),'embedded and same-origin recorder implementations diverged');
for(const file of ['studio-panel.ts','studio-instrument.ts','instrument-controls.ts']){
 const source=await readFile(new URL('../src/ui/'+file,import.meta.url),'utf8');
 for(const m of source.matchAll(/data-st-action="([a-z][a-z-]+)"/g))assert.ok(inventory.includes(m[1]),'unhandled button '+file+' '+m[1]);
}
const browser=await type.launch({headless:true});
const results=[],covered=new Set(),groups=[];
async function runGroup(group){
 const context=await browser.newContext({...devices['iPad Pro 11'],viewport:{width:1194,height:834},acceptDownloads:true});
 let page,lastAction=null,failure;
 const begin=results.length;
 try{
 page=await context.newPage();
 const errors=[];
 page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{
  window.controlAudit=[];window.controlFaults=[];window.recorderAttempts=0;
  // Fail exactly the first recorder registration, not a PWA precache fetch.
  // Subsequent calls go through the real browser implementation.
  const AC=window.AudioContext||window.webkitAudioContext;
  if(AC){
   const observed=new Proxy(AC,{construct(target,args,newTarget){
    const c=Reflect.construct(target,args,newTarget),w=c.audioWorklet;
    if(w){
     const add=w.addModule;
     Object.defineProperty(w,'addModule',{configurable:true,value:function(url,...options){
      if(new URL(String(url),location.href).pathname.endsWith('/sy1-recorder-worklet.js')){
       window.recorderAttempts++;
       if(window.recorderAttempts===1)return Promise.reject(Error('injected recorder registration failure'));
      }
      return Reflect.apply(add,this,[url,...options]);
     }});
    }
    return c;
   }});
   if(window.AudioContext)window.AudioContext=observed;else window.webkitAudioContext=observed;
  }
  window.addEventListener('sy1-studio-take-error',e=>controlFaults.push(String(e.detail)));
  window.addEventListener('unhandledrejection',e=>controlFaults.push(String(e.reason)));
  document.addEventListener('click',e=>{
   const el=e.target.closest?.('[data-st-action]');
   if(el)controlAudit.push({action:el.dataset.stAction,trusted:e.isTrusted,at:performance.now()});
  },true);
 });
  await page.goto(new URL('?studio=1&startupProfile=1',base).href);
 await page.waitForFunction(()=>!!window.SY1_STUDIO);
 await page.evaluate(async()=>{
  await SY1_STUDIO.ready;SY1_STUDIO.open();
  const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
  const lead={...structuredClone(first),id:'control-lead',name:'Lead',armed:true,volume:.55,freezeMode:'live',events:[],regions:[]};
  const backing={...structuredClone(first),id:'control-backing',name:'Backing',armed:false,volume:.15,freezeMode:'live',regions:undefined,
   events:[{type:'noteOn',tick:0,midi:60,velocity:.65},{type:'noteOff',tick:11520,midi:60}]};
  await e.loadProject({...p,name:'Control acceptance',bars:8,tracks:[lead,backing],focusedTrackId:lead.id});
  for(const id of [lead.id,backing.id]){
    e.setTrackMachine(id,'tabriz');const t=e.getTrack(id);t.setParam('arpOn','off');t.setParam('hold','off');
  }
  e.setBpm(120);e.setLoopEnabled(false);e.setRecordingSettings({countIn:false,metronome:false,mode:'overdub'});e.seekToTick(0);
 });
 const wait=async(fn,arg)=>page.waitForFunction(fn,arg,{timeout:12000});
 const state=()=>page.evaluate(()=>{const e=SY1_STUDIO.engine,s=e.getTransportSnapshot();return {tick:s.currentTick,playing:s.playing,recording:s.recording,pending:e.getTransportPending(),faults:[...controlFaults]};});
 const tap=async(selector,action,expectation,arg)=>{
  lastAction={action,selector,arg,phase:'tap'};
  const button=page.locator(selector).filter({visible:true}).first();
  const old=await page.evaluate(()=>controlAudit.length);
  await button.tap({timeout:8000});
  lastAction.phase='trusted click';
  await wait(old=>controlAudit.length>old,old);
  const clicks=await page.evaluate(old=>controlAudit.slice(old),old);
  assert.equal(clicks.length,1,'duplicate click '+action);
  assert.equal(clicks[0].action,action);assert.equal(clicks[0].trusted,true);
  lastAction.phase='functional state';
  await wait(expectation,arg);
  const completed=await page.evaluate(()=>performance.now());
  const s=await state();
  assert.deepEqual(s.faults,[],'runtime fault '+action);
  covered.add(action);results.push({group,action,selector,observedMs:Math.round(completed-clicks[0].at),state:s});
  lastAction=null;
 };
 const recordingReady=()=>{const e=SY1_STUDIO.engine,r=e.recorder;return e.isRecording()&&e.isPlaying()&&!e.getTransportPending()&&r?.firstFrame!=null&&e.canCapturePerformanceAt(r.ctx.currentTime);};
 const stopped=()=>{const e=SY1_STUDIO.engine;return !e.isPlaying()&&!e.isRecording()&&!e.getTransportPending();};
 const playing=()=>{const e=SY1_STUDIO.engine;return e.isPlaying()&&!e.getTransportPending()&&e.getSharedStartDiagnostics()?.firstPcmMs!=null;};
 const note=async(key)=>{
  await page.keyboard.down(key);await page.waitForTimeout(140);await page.keyboard.up(key);
 };
 const verifyTake=async(old)=>{
  await wait(old=>{const e=SY1_STUDIO.engine,t=e.getLastLiveTake();return t&&t.frames>0&&t.createdAt>old&&!e.getTransportPending();},old);
  const evidence=await page.evaluate(async()=>{
   const e=SY1_STUDIO.engine,t=e.getLastLiveTake(),bytes=new Uint8Array(await t.wav.arrayBuffer());
   return {frames:t.frames,duration:t.durationSec,bytes:bytes.length,nonzero:bytes.subarray(44).some(b=>b!==0),
    warnings:e.getTransportSnapshot().liveRecWarning,events:e.getTrack('control-lead').events};
  });
  assert.ok(evidence.nonzero&&evidence.frames>0&&evidence.bytes>44,'WAV did not contain audio');
  assert.equal(evidence.warnings,'');
  assert.ok(evidence.events.some(x=>x.type==='noteOn')&&evidence.events.some(x=>x.type==='noteOff'),'no recorded MIDI');
  return evidence;
 };
 if(group==='transport'){
 // Cold Record is an actual tap, including module retry and real WAV.
 await tap('#st-rec-btn','record',recordingReady);
 await note('a');
 await wait(()=>SY1_STUDIO.engine.getTrack('control-lead').events.some(x=>x.type==='noteOff'));
 await tap('#st-rec-btn','record',stopped);
 const first=await verifyTake(0);
 const recorderRequests=await page.evaluate(()=>recorderAttempts);
 assert.ok(recorderRequests>=2,'transient module failure did not retry');
 // Rewind, Play, then record in the already running renderer.
 await tap('#st-rewind-btn','rewind',()=>SY1_STUDIO.engine.getTransportSnapshot().currentTick===0);
 await tap('#st-play-btn','play',playing);
 const prior=await page.evaluate(()=>{const e=SY1_STUDIO.engine;window.controlGraph=e.sharedTransport.graph;return e.getLastLiveTake().createdAt;});
 await tap('#st-rec-btn','record',recordingReady);
 assert.equal(await page.evaluate(()=>SY1_STUDIO.engine.sharedTransport.graph===controlGraph),true,'punch-in rebuilt the graph');
 await note('s');
 await tap('#st-stop-btn','stop',stopped);
 const second=await verifyTake(prior);
 assert.equal((await state()).tick,0);
 // Normal playback pause retains position, Stop rewinds.
 await tap('#st-play-btn','play',playing);
 await wait(()=>SY1_STUDIO.engine.getTransportSnapshot().currentTick>100);
 await tap('#st-play-btn','play',stopped);
 assert.ok((await state()).tick>0,'Pause rewound');
 await tap('#st-stop-btn','stop',()=>SY1_STUDIO.engine.getTransportSnapshot().currentTick===0);
 console.log('MOWJ_RECORD_EVIDENCE',JSON.stringify({browser:browserName,recorderRequests,first:{frames:first.frames,bytes:first.bytes,events:first.events.length},second:{frames:second.frames,bytes:second.bytes,events:second.events.length}}));
 }
 if(group==='settings'){
 // Reproduce a redraw between trusted pointer down/up for a real button.
 const loop=page.locator('#st-loop-btn');
 const before=await page.evaluate(()=>SY1_STUDIO.engine.getTransportSnapshot().loopEnabled);
 const box=await loop.boundingBox();assert.ok(box);
 const oldClicks=await page.evaluate(()=>controlAudit.length);
 await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();
 await page.evaluate(()=>{window.pressedControl=document.querySelector('#st-loop-btn');SY1_STUDIO.engine.setBpm(121);});
 await page.waitForTimeout(80);
 assert.equal(await page.evaluate(()=>pressedControl.isConnected),true,'render destroyed pressed button');
 await page.mouse.up();
 await wait(before=>SY1_STUDIO.engine.getTransportSnapshot().loopEnabled!==before,before);
 const actual=await page.evaluate(old=>controlAudit.slice(old),oldClicks);
 assert.equal(actual.length,1);assert.equal(actual[0].action,'toggle-loop');assert.equal(actual[0].trusted,true);
 covered.add('toggle-loop');results.push({action:'toggle-loop',pressSurvivedRedraw:true});
 await tap('#st-loop-btn','toggle-loop',()=>!SY1_STUDIO.engine.getTransportSnapshot().loopEnabled);
 await tap('#st-click-btn','metronome',()=>SY1_STUDIO.engine.getRecordingSettings().metronome);
 await tap('#st-click-btn','metronome',()=>!SY1_STUDIO.engine.getRecordingSettings().metronome);
 await tap('#st-settings-btn','toggle-settings-menu',()=>document.querySelector('#st-settings-btn').getAttribute('aria-expanded')==='true');
 await tap('#st-countin-btn','count-in',()=>SY1_STUDIO.engine.getRecordingSettings().countIn);
 await tap('#st-keys-toggle','toggle-keys',()=>document.querySelector('#st-keys-toggle').getAttribute('aria-checked')==='true');
 for(const mode of ['takes','replace','overdub']){
  await tap('[data-st-action="set-rec-mode"][data-rec-mode="'+mode+'"]','set-rec-mode',mode=>SY1_STUDIO.engine.getTransportSnapshot().recordingMode===mode&&document.querySelector('[data-st-action="set-rec-mode"][data-rec-mode="'+mode+'"]')?.getAttribute('aria-checked')==='true',mode);
 }
 await tap('#st-settings-btn','toggle-settings-menu',()=>document.querySelector('#st-settings-btn').getAttribute('aria-expanded')==='false');
 const priorEvents=await page.evaluate(()=>JSON.stringify(SY1_STUDIO.engine.getTrack('control-lead').events));
 await tap('#st-rec-btn','record',()=>SY1_STUDIO.engine.isRecording()&&SY1_STUDIO.engine.getCountInBeat()>0);
 await tap('#st-stop-btn','stop',stopped);
 assert.equal(await page.evaluate(()=>JSON.stringify(SY1_STUDIO.engine.getTrack('control-lead').events)),priorEvents,'cancelled count-in modified MIDI');
 await tap('#st-settings-btn','toggle-settings-menu',()=>document.querySelector('#st-settings-btn').getAttribute('aria-expanded')==='true');
 await tap('#st-countin-btn','count-in',()=>!SY1_STUDIO.engine.getRecordingSettings().countIn);
 await tap('#st-keys-toggle','toggle-keys',()=>document.querySelector('#st-keys-toggle').getAttribute('aria-checked')==='false');
 const bar=await page.locator('[data-st-action="set-bars"]').filter({visible:true}).first().getAttribute('data-st-bars');
 await tap('[data-st-action="set-bars"][data-st-bars="'+bar+'"]','set-bars',bar=>SY1_STUDIO.engine.getTransportSnapshot().bars===Number(bar),bar);
 await tap('#st-settings-btn','toggle-settings-menu',()=>document.querySelector('#st-settings-btn').getAttribute('aria-expanded')==='false');
 }
 if(group==='workspace'){
 // Mixer/track actions must apply the actual model, not just CSS.
 const track='control-backing';
 for(const [action,key] of [['toggle-arm','armed'],['toggle-mute','mute'],['toggle-solo','solo']]){
   const before=await page.evaluate(({track,key})=>SY1_STUDIO.engine.getTrack(track)[key],{track,key});
   const selector='[data-st-action="'+action+'"][data-track-id="'+track+'"]';
   await tap(selector,action,({track,key,before})=>SY1_STUDIO.engine.getTrack(track)[key]!==before,{track,key,before});
   await tap(selector,action,({track,key,before})=>SY1_STUDIO.engine.getTrack(track)[key]===before,{track,key,before});
 }
 await tap('[data-st-action="focus-track"][data-track-id="'+track+'"]','focus-track',id=>SY1_STUDIO.engine.getFocusedTrack().id===id,track);
 await tap('[data-st-action="focus-track"][data-track-id="control-lead"]','focus-track',()=>SY1_STUDIO.engine.getFocusedTrack().id==='control-lead');
 await tap('#st-tab-mixer','dock-tab',()=>!!document.querySelector('.st-mixer'));
 await tap('#st-tab-pianoroll','dock-tab',()=>document.querySelector('#st-tab-pianoroll').getAttribute('aria-selected')==='true');
 await tap('[data-st-action="mowj-edit-midi"]','mowj-edit-midi',()=>document.querySelector('.st-daw').classList.contains('is-dock-expanded'));
 await tap('[data-st-action="mowj-arrange"]','mowj-arrange',()=>!document.querySelector('.st-daw').classList.contains('is-dock-expanded'));
 await tap('[data-st-action="arr-zoom-in"]','arr-zoom-in',()=>!document.querySelector('[data-st-action="arr-zoom-fit"]').classList.contains('is-active'));
 await tap('[data-st-action="arr-zoom-out"]','arr-zoom-out',()=>document.querySelector('[data-st-action="arr-zoom-fit"]').classList.contains('is-active'));
 await tap('[data-st-action="arr-zoom-in"]','arr-zoom-in',()=>!document.querySelector('[data-st-action="arr-zoom-fit"]').classList.contains('is-active'));
 await tap('[data-st-action="arr-zoom-fit"]','arr-zoom-fit',()=>document.querySelector('[data-st-action="arr-zoom-fit"]').classList.contains('is-active'));
 await tap('.mw-nav-browser','toggle-browser',()=>!document.querySelector('#st-browser').hidden);
 await tap('[data-st-action="browser-machine"][data-st-machine="synths"]','browser-machine',()=>document.querySelector('[data-st-machine="synths"].is-active')!==null);
 const favBefore=await page.locator('#st-browser-fav-btn').getAttribute('aria-pressed');
 await tap('#st-browser-fav-btn','browser-toggle-favs',old=>document.querySelector('#st-browser-fav-btn').getAttribute('aria-pressed')!==old,favBefore);
 await tap('#st-browser-fav-btn','browser-toggle-favs',old=>document.querySelector('#st-browser-fav-btn').getAttribute('aria-pressed')===old,favBefore);
 const preset=page.locator('[data-st-action="browser-pick-preset"]').filter({visible:true}).first();
 const presetId=await preset.getAttribute('data-st-preset'),machineId=await preset.getAttribute('data-st-machine');
 const star='[data-st-action="browser-star"][data-st-machine="'+machineId+'"][data-st-preset="'+presetId+'"]';
 const starred=await page.locator(star).getAttribute('aria-pressed');
 await tap(star,'browser-star',({star,starred})=>document.querySelector(star).getAttribute('aria-pressed')!==starred,{star,starred});
 await tap(star,'browser-star',({star,starred})=>document.querySelector(star).getAttribute('aria-pressed')===starred,{star,starred});
 await tap('[data-st-action="browser-pick-preset"][data-st-machine="'+machineId+'"][data-st-preset="'+presetId+'"]','browser-pick-preset',({presetId,machineId})=>{const t=SY1_STUDIO.engine.getFocusedTrack();return t.presetId===presetId&&t.machineId===machineId;},{presetId,machineId});
 if(await page.locator('#st-browser').isVisible())await tap('.mw-nav-browser','toggle-browser',()=>document.querySelector('#st-browser').hidden);
 const count=await page.evaluate(()=>SY1_STUDIO.engine.getTracks().length);
 await tap('#st-add-track-btn','add-track',count=>SY1_STUDIO.engine.getTracks().length===count+1,count);
 }
 if(group==='project'){
 // File/project controls use only this isolated browser's synthetic data.
 const projectId=await page.evaluate(()=>SY1_STUDIO.engine.getProjectId());
 await tap('#st-save-btn','save-project',()=>document.querySelector('#st-save-state')?.textContent?.trim()==='Saved');
 const persisted=await page.evaluate(async id=>{const r=await SY1_STUDIO.storage.loadProject(id);return r.ok&&r.data?.id===id;},projectId);
 assert.ok(persisted,'Save did not persist actual project');
 await tap('#st-open-btn','toggle-open-drawer',()=>!!document.querySelector('#st-open-drawer'));
 await tap('#st-rename-project-btn','rename-current-project',()=>!!document.querySelector('#st-project-name-dialog'));
 await tap('#st-project-name-cancel-btn','cancel-project-name-modal',()=>!document.querySelector('#st-project-name-dialog'));
 await tap('#st-rename-project-btn','rename-current-project',()=>!!document.querySelector('#st-project-name-dialog'));
 await page.locator('#st-project-name-modal-input').fill('Control renamed');
 await tap('#st-project-name-confirm-btn','confirm-project-name-modal',()=>SY1_STUDIO.engine.getProjectName()==='Control renamed'&&!document.querySelector('#st-project-name-dialog'));
 await wait(async id=>{const r=await SY1_STUDIO.storage.loadProject(id);return r.ok&&r.data?.name==='Control renamed';},projectId);
 await tap('#st-duplicate-project-btn','duplicate-current-project',()=>!!document.querySelector('#st-project-name-dialog'));
 await page.locator('#st-project-name-modal-input').fill('Control independent copy');
 await tap('#st-project-name-confirm-btn','confirm-project-name-modal',old=>SY1_STUDIO.engine.getProjectId()!==old&&SY1_STUDIO.engine.getProjectName()==='Control independent copy'&&document.querySelector('#st-save-state')?.textContent?.trim()==='Saved',projectId);
 const copyId=await page.evaluate(()=>SY1_STUDIO.engine.getProjectId());
 assert.ok(await page.evaluate(async({projectId,copyId})=>{const [a,b]=await Promise.all([SY1_STUDIO.storage.loadProject(projectId),SY1_STUDIO.storage.loadProject(copyId)]);return a.ok&&b.ok&&a.data?.id!==b.data?.id;},{projectId,copyId}),'Save As overwrote original');
 const savedSelector=action=>'[data-st-action="'+action+'"][data-project-id="'+projectId+'"]';
 await tap(savedSelector('delete-saved-project'),'delete-saved-project',()=>!!document.querySelector('#st-delete-project-dialog'));
 await tap('#st-delete-project-cancel-btn','cancel-delete-project',()=>!document.querySelector('#st-delete-project-dialog'));
 assert.ok(await page.evaluate(async id=>(await SY1_STUDIO.storage.loadProject(id)).data?.id===id,projectId),'Cancel deleted original');
 await tap(savedSelector('open-saved-project'),'open-saved-project',id=>SY1_STUDIO.engine.getProjectId()===id&&!document.querySelector('#st-open-drawer'),projectId);
 // A real export action and real file chooser must survive a full rerender.
 await tap('#st-export-menu-btn','toggle-export-menu',()=>document.querySelector('#st-export-menu-btn').getAttribute('aria-expanded')==='true');
 const download=page.waitForEvent('download',{timeout:15000});
 await tap('#st-export-project','export-project',()=>document.querySelector('#st-status')?.textContent?.startsWith('Exported '));
 const exported=await download;
 const bytes=await readFile(await exported.path());
 assert.ok(bytes.length>100,'empty project export');
 const imported=JSON.parse(bytes.toString('utf8'));imported.name='Control imported';
 await tap('#st-export-menu-btn','toggle-export-menu',()=>document.querySelector('#st-export-menu-btn').getAttribute('aria-expanded')==='true');
 const chooser=page.waitForEvent('filechooser',{timeout:8000});
 await tap('#st-import-project-btn','trigger-import-project',()=>document.querySelector('#st-export-menu-btn').getAttribute('aria-expanded')==='false');
 const selected=await chooser;
 await selected.setFiles({name:'control.sy1studio',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(imported))});
 await wait(()=>SY1_STUDIO.engine.getProjectName()==='Control imported');
 assert.notEqual(await page.evaluate(()=>SY1_STUDIO.engine.getProjectId()),projectId,'import collided with saved project');
 }
 assert.deepEqual(errors,[]);
 }catch(error){
   failure=error;
   let evidence=null;
   try{evidence=await page?.evaluate(()=>({
     state:SY1_STUDIO?.engine.getTransportSnapshot(),
     pending:SY1_STUDIO?.engine.getTransportPending(),
     settings:SY1_STUDIO?.engine.getRecordingSettings(),
     clicks:controlAudit.slice(-5),faults:controlFaults,
     status:document.querySelector('#st-status')?.textContent,
     active:document.activeElement?.outerHTML?.slice(0,300),
     menus:[...document.querySelectorAll('#st-export-menu [data-st-action]')].filter(e=>e.getBoundingClientRect().width>0).map(e=>({action:e.dataset.stAction,mode:e.dataset.recMode,checked:e.getAttribute('aria-checked')}))
   }));}catch{}
   console.error('MOWJ_CONTROL_FAILURE',JSON.stringify({browser:browserName,group,lastAction,error:String(error),stack:error.stack,evidence}));
 }finally{
   groups.push({group,passed:!failure,actions:results.length-begin,error:failure?String(failure):null});
   await context.close();
 }
}
try{
 for(const group of ['transport','settings','workspace','project'])await runGroup(group);
}finally{
 console.log('MOWJ_CONTROL_ACCEPTANCE',JSON.stringify({browser:browserName,complete:groups.length===4&&groups.every(g=>g.passed),handlers:inventory.length,groups,verifiedTrustedActions:[...covered].sort(),notVerifiedByThisSuite:inventory.filter(a=>!covered.has(a)),results}));
 await browser.close();
}
assert.ok(groups.length===4&&groups.every(g=>g.passed),'One or more independent Studio control groups failed');
