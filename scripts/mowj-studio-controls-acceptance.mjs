// Real trusted touch acceptance, not direct engine invocation of the actions
// being checked. Fixtures and read-only state assertions use the Studio API.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile,readdir} from 'node:fs/promises';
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
const plannedGroups=['transport','settings','workspace','project','region-editing','instrument','drums','exports','project-lifecycle','recovery-integrity','arp-close','bushehr-pads','kit-library'];
// Do not count unrendered legacy handlers as tested controls.
const unrendered=['close-studio','drum-pick-kit','open-browser-for-track','track-drum-live'];
async function scan(dir){
 const found=[];
 for(const item of await readdir(dir,{withFileTypes:true})){
  const url=new URL(item.name+(item.isDirectory()?'/':''),dir);
  if(item.isDirectory())found.push(...await scan(url));
  else if(/\.(ts|tsx|js|jsx|mjs|html)$/.test(item.name))found.push({path:url.pathname,content:await readFile(url,'utf8')});
 }
 return found;
}
const sources=await scan(new URL('../src/',import.meta.url));
sources.push({path:'index.html',content:await readFile(new URL('../index.html',import.meta.url),'utf8')});
for(const action of unrendered){
 const locations=sources.flatMap(f=>f.content.split('\n').flatMap((line,i)=>line.includes(action)?[{path:f.path,line:i+1,text:line.trim()}]:[]));
 assert.equal(locations.length,1,'legacy action acquired a renderer or new reference: '+JSON.stringify(locations));
 assert.ok(locations[0].path.endsWith('/ui/studio-panel.ts')&&locations[0].text.startsWith('case "'+action+'"'),'unproven unrendered action '+action);
}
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
  window.recorderRegistrationAudit=[];window.workletAudit=[];
  // Instrument the actual Worklet method owner, not one JS wrapper returned
  // by an audioWorklet getter. WebKit may expose different wrappers.
  // Exactly one injected rejection; all later calls remain real registrations.
  const patched=new WeakSet();
  const instrument=object=>{
   if(!object)return;
   let owner=object;
   while(owner&&!Object.prototype.hasOwnProperty.call(owner,'addModule'))owner=Object.getPrototypeOf(owner);
   if(!owner||patched.has(owner))return;
   const descriptor=Object.getOwnPropertyDescriptor(owner,'addModule');
   if(typeof descriptor?.value!=='function')return;
   const add=descriptor.value;
   Object.defineProperty(owner,'addModule',{...descriptor,value:function(url,...options){
    const path=new URL(String(url),location.href).pathname;
    const entry={path,at:performance.now(),outcome:'pending'};
    workletAudit.push(entry);
    if(path.endsWith('/sy1-recorder-worklet.js')){
     window.recorderAttempts++;
     recorderRegistrationAudit.push(entry);
     if(window.recorderAttempts===1){entry.outcome='injected-rejection';return Promise.reject(Error('injected recorder registration failure'));}
    }
    return Reflect.apply(add,this,[url,...options]).then(v=>{entry.outcome='registered';return v;},e=>{entry.outcome='error';entry.error=String(e);throw e;});
   }});
   patched.add(owner);
  };
  instrument(window.Worklet?.prototype);instrument(window.AudioWorklet?.prototype);
  const AC=window.AudioContext||window.webkitAudioContext;
  if(AC){
   const observed=new Proxy(AC,{construct(target,args,newTarget){
    const c=Reflect.construct(target,args,newTarget);instrument(c.audioWorklet);return c;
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
 const tap=async(selector,action,expectation,arg,postCheck)=>{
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
  if(postCheck){lastAction.phase='output validation';await postCheck();}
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
 const registration=await page.evaluate(()=>({attempts:recorderAttempts,entries:recorderRegistrationAudit,modules:workletAudit}));
 const recorderRequests=registration.attempts;
 assert.ok(recorderRequests>=2&&registration.entries[0]?.outcome==='injected-rejection'&&registration.entries.slice(1).some(x=>x.outcome==='registered'),'transient module failure did not retry: '+JSON.stringify(registration));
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

 if(group==='region-editing'){
  await page.evaluate(()=>{
   const e=SY1_STUDIO.engine,t=e.getTrack('control-lead');
   t.replaceNoteSpans([{midi:60,startTick:120,endTick:480,velocity:.75}]);
   e.regions.select(e.regions.regions(t.id)[0].id);
   e.setFocusedTrack(t.id);
  });
  const initial=await page.evaluate(()=>JSON.stringify(SY1_STUDIO.engine.regions.regions('control-lead')));
  const originalCount=JSON.parse(initial).length;
  assert.ok(originalCount>0);
  const menuOpen=()=>document.querySelector('#st-export-menu-btn')?.getAttribute('aria-expanded')==='true';
  await tap('#st-export-menu-btn','toggle-export-menu',menuOpen);
  await tap('[data-st-action="copy-region"]','copy-region',()=>SY1_STUDIO.engine.regions.canPaste());
  await page.evaluate(()=>SY1_STUDIO.engine.seekToTick(3840));
  await tap('[data-st-action="paste-region"]','paste-region',n=>SY1_STUDIO.engine.regions.regions('control-lead').length===n+1,originalCount);
  await tap('[data-st-action="paste-region-in-place"]','paste-region-in-place',n=>SY1_STUDIO.engine.regions.regions('control-lead').length===n+2,originalCount);
  const pasted=await page.evaluate(()=>JSON.stringify(SY1_STUDIO.engine.regions.regions('control-lead')));
  await tap('#st-export-menu-btn','toggle-export-menu',()=>document.querySelector('#st-export-menu-btn').getAttribute('aria-expanded')==='false');
  await tap('#st-undo-btn','undo',n=>SY1_STUDIO.engine.regions.regions('control-lead').length===n+1,originalCount);
  await tap('#st-redo-btn','redo',before=>JSON.stringify(SY1_STUDIO.engine.regions.regions('control-lead'))===before,pasted);
  await tap('#st-export-menu-btn','toggle-export-menu',menuOpen);
  await tap('[data-st-action="clear-track"]','clear-track',()=>!!document.querySelector('#st-clear-dialog'));
  await tap('#st-clear-cancel-btn','cancel-clear-track',before=>!document.querySelector('#st-clear-dialog')&&JSON.stringify(SY1_STUDIO.engine.regions.regions('control-lead'))===before,pasted);
  await tap('#st-export-menu-btn','toggle-export-menu',menuOpen);
  await tap('[data-st-action="clear-track"]','clear-track',()=>!!document.querySelector('#st-clear-dialog'));
  await tap('#st-clear-confirm-btn','confirm-clear-track',()=>SY1_STUDIO.engine.regions.regions('control-lead').length===0&&SY1_STUDIO.engine.getTrack('control-lead').events.length===0);
  await tap('#st-undo-btn','undo',before=>JSON.stringify(SY1_STUDIO.engine.regions.regions('control-lead'))===before,pasted);
  await tap('#st-tab-pianoroll','dock-tab',()=>document.querySelector('#st-tab-pianoroll').getAttribute('aria-selected')==='true');
  await tap('#st-dock-expand','dock-expand',()=>document.querySelector('.st-daw').classList.contains('is-dock-expanded'));
  await tap('#st-dock-expand','dock-expand',()=>!document.querySelector('.st-daw').classList.contains('is-dock-expanded'));
  await tap('#st-dock-collapse','dock-collapse',()=>document.querySelector('.st-daw').classList.contains('is-dock-collapsed'));
  await tap('#st-dock-collapse','dock-collapse',()=>!document.querySelector('.st-daw').classList.contains('is-dock-collapsed'));
  await page.evaluate(()=>{const e=SY1_STUDIO.engine;e.setFocusedTrack('control-backing');e.setTrackArmed('control-backing',false);e.setTrackMidiChannel('control-backing',0);});
  await tap('#st-export-menu-btn','toggle-export-menu',menuOpen);
  await tap('[data-st-action="toggle-freeze"]','toggle-freeze',()=>SY1_STUDIO.engine.getTrackFrozen('control-backing'));
  await tap('#st-export-menu-btn','toggle-export-menu',menuOpen);
  await tap('[data-st-action="toggle-freeze"]','toggle-freeze',()=>!SY1_STUDIO.engine.getTrackFrozen('control-backing'));
  await tap('#st-settings-btn','toggle-settings-menu',()=>document.querySelector('#st-settings-btn').getAttribute('aria-expanded')==='true');
  const stable=await page.evaluate(()=>SY1_STUDIO.engine.isFiniteScoreExperimentEnabled());
  await tap('#st-stable-audio-toggle','toggle-stable-audio',before=>SY1_STUDIO.engine.isFiniteScoreExperimentEnabled()!==before,stable);
  await tap('#st-stable-audio-toggle','toggle-stable-audio',before=>SY1_STUDIO.engine.isFiniteScoreExperimentEnabled()===before,stable);
 }
 if(group==='instrument'){
  await page.evaluate(()=>{const e=SY1_STUDIO.engine;e.setTrackMachine('control-lead','nishapur');e.setFocusedTrack('control-lead');});
  await tap('#st-tab-instrument','open-track-instrument',()=>document.querySelector('#sy1-panel').dataset.studioInstrument==='true');
  const old=await page.evaluate(()=>SY1_STUDIO.engine.getFocusedTrack().presetId);
  await tap('[data-st-action="inst-preset-next"]','inst-preset-next',old=>SY1_STUDIO.engine.getFocusedTrack().presetId!==old,old);
  await tap('[data-st-action="inst-preset-prev"]','inst-preset-prev',old=>SY1_STUDIO.engine.getFocusedTrack().presetId===old,old);
  const tab=page.locator('[data-st-action="inst-page"][data-st-page]:not(.active)').filter({visible:true}).first();
  const pg=await tab.getAttribute('data-st-page');
  await tap('[data-st-action="inst-page"][data-st-page="'+pg+'"]','inst-page',pg=>document.querySelector('#sy1-panel .synth-panel').dataset.page===pg,pg);
  await tap('[data-st-action="inst-page"][data-st-page="all"]','inst-page',()=>document.querySelector('#sy1-panel .synth-panel').dataset.page==='all');
  const choice=await page.evaluate(()=>{
   const t=SY1_STUDIO.engine.getFocusedTrack();
   return [...document.querySelectorAll('#sy1-panel [data-st-action="param-choice"]')].filter(el=>el.getBoundingClientRect().width>0&&String(t.patch[el.dataset.stParam])!==el.dataset.stValue).map(el=>({key:el.dataset.stParam,value:el.dataset.stValue}))[0];
  });
  assert.ok(choice,'no editable parameter choice');
  await tap('[data-st-action="param-choice"][data-st-param="'+choice.key+'"][data-st-value="'+choice.value+'"]','param-choice',({key,value})=>String(SY1_STUDIO.engine.getFocusedTrack().patch[key])===value,choice);
  const toggle=await page.evaluate(()=>{
   const el=[...document.querySelectorAll('#sy1-panel [data-st-action="param-toggle"]')].find(el=>el.getBoundingClientRect().width>0);
   return el&&{key:el.dataset.stParam,before:String(SY1_STUDIO.engine.getFocusedTrack().patch[el.dataset.stParam])};
  });
  assert.ok(toggle,'no editable parameter switch');
  await tap('[data-st-action="param-toggle"][data-st-param="'+toggle.key+'"]','param-toggle',({key,before})=>String(SY1_STUDIO.engine.getFocusedTrack().patch[key])!==before,toggle);
  await tap('#st-inst-back-btn','close-track-instrument',()=>!document.querySelector('#sy1-studio').hidden);
 }
 if(group==='drums'){
  await page.evaluate(()=>{const e=SY1_STUDIO.engine;e.setTrackMachine('control-lead','kerman');e.setFocusedTrack('control-lead');});
  await tap('#st-tab-instrument','open-track-instrument',()=>document.querySelector('#sy1-panel .synth-panel')?.dataset.machine==='kerman');
  await tap('[data-st-action="inst-page"][data-st-page="steps"]','inst-page',()=>document.querySelector('#sy1-panel .synth-panel').dataset.page==='steps');
  const bpm=await page.evaluate(()=>SY1_STUDIO.engine.getBpm());
  await tap('[data-st-action="bpm-up"]','bpm-up',bpm=>SY1_STUDIO.engine.getBpm()===bpm+1,bpm);
  await tap('[data-st-action="bpm-down"]','bpm-down',bpm=>SY1_STUDIO.engine.getBpm()===bpm,bpm);
  // A pair of real taps must alter the tempo; infer the expected BPM from
  // actual dispatched timestamps, including the engine's documented clamp.
  const taps=await page.evaluate(()=>controlAudit.length);
  const tempo=page.locator('[data-st-action="bpm-tap"]').filter({visible:true}).first();
  await tempo.tap();await page.waitForTimeout(330);await tempo.tap();
  await wait(old=>controlAudit.length===old+2,taps);
  const tempoEvidence=await page.evaluate(old=>{
   const a=controlAudit.slice(old);return {a,bpm:SY1_STUDIO.engine.getBpm()};
  },taps);
  assert.ok(tempoEvidence.a.every(a=>a.trusted&&a.action==='bpm-tap'));
  const expected=Math.max(40,Math.min(240,60000/(tempoEvidence.a[1].at-tempoEvidence.a[0].at)));
  assert.ok(Math.abs(tempoEvidence.bpm-expected)<3,'tap tempo '+JSON.stringify(tempoEvidence));
  covered.add('bpm-tap');results.push({group,action:'bpm-tap',bpm:tempoEvidence.bpm,expected});
  await tap('[data-st-action="track-drum-pattern"][data-index="1"]','track-drum-pattern',()=>SY1_STUDIO.engine.getFocusedTrack().getTrackDrumBank().selected===1);
  await tap('[data-st-action="track-seq-options"]','track-seq-options',()=>document.querySelector('.st-seq-settings')?.hidden===false);
  await tap('[data-st-action="track-drum-len"][data-len="12"]','track-drum-len',()=>{const b=SY1_STUDIO.engine.getFocusedTrack().getTrackDrumBank();return b.patterns[b.selected].len===12;});
  await tap('[data-st-action="track-drum-clear"]','track-drum-clear',()=>{const b=SY1_STUDIO.engine.getFocusedTrack().getTrackDrumBank();return Object.values(b.patterns[b.selected].steps).every(row=>row.every(v=>!v));});
  await tap('[data-st-action="track-seq-toggle"]','track-seq-toggle',()=>document.querySelector('.st-seq-grid')?.hidden===true);
  await tap('[data-st-action="track-seq-toggle"]','track-seq-toggle',()=>document.querySelector('.st-seq-grid')?.hidden===false);
  await tap('[data-st-action="drum-select-voice"][data-st-drum-voice="kick"]','drum-select-voice',()=>document.querySelector('[data-st-action="drum-select-voice"][data-st-drum-voice="kick"].active')!==null);
  await tap('[data-st-action="track-drum-step"][data-index="0"]','track-drum-step',()=>{const b=SY1_STUDIO.engine.getFocusedTrack().getTrackDrumBank();return !!b.patterns[b.selected].steps.kick[0];});
  const edit=await page.locator('[data-st-action="track-drum-edit"]').filter({visible:true}).first().textContent();
  await tap('[data-st-action="track-drum-edit"]','track-drum-edit',old=>document.querySelector('[data-st-action="track-drum-edit"]').textContent!==old,edit);
  await tap('[data-st-action="track-drum-preview"]','track-drum-preview',()=>{const e=SY1_STUDIO.engine,p=e.sharedDrumPreview;return e.isDrumPreviewEnabled('control-lead')&&p?.transport?.startDiagnostics?.firstPcmMs!=null;});
  await tap('[data-st-action="track-drum-preview"]','track-drum-preview',()=>!SY1_STUDIO.engine.isDrumPreviewEnabled('control-lead'));
  const file=page.waitForEvent('download',{timeout:15000});
  await tap('[data-st-action="track-drum-download"]','track-drum-download',()=>true,undefined,async()=>{
   const b=await readFile(await (await file).path());assert.equal(b.subarray(0,4).toString(),'MThd');assert.ok(b.length>22);
  });
  const count=await page.evaluate(()=>SY1_STUDIO.engine.regions.regions('control-lead').length);
  await tap('[data-st-action="track-drum-insert"]','track-drum-insert',count=>!document.querySelector('#sy1-studio').hidden&&SY1_STUDIO.engine.regions.regions('control-lead').length===count+1,count);
  assert.ok(await page.evaluate(()=>SY1_STUDIO.engine.getTrack('control-lead').events.some(e=>e.type==='noteOn')));
 }
 if(group==='exports'){
  await page.evaluate(()=>{
   const e=SY1_STUDIO.engine;e.setBars(1);e.setBpm(150);
   e.getTrack('control-lead').replaceNoteSpans([{midi:60,startTick:0,endTick:960,velocity:.75}]);
   e.getTrack('control-backing').replaceNoteSpans([{midi:67,startTick:0,endTick:960,velocity:.7}]);
  });
  const files=[];
  const download=async(selector,action,kind,count,expectation)=>{
   await tap('#st-export-menu-btn','toggle-export-menu',()=>document.querySelector('#st-export-menu-btn').getAttribute('aria-expanded')==='true');
   const received=[],collect=d=>received.push(d);page.on('download',collect);
   try{
    await tap(selector,action,expectation,undefined,async()=>{
     const deadline=Date.now()+15000;
     while(received.length<count&&Date.now()<deadline)await page.waitForTimeout(25);
     assert.equal(received.length,count,'download count '+action);
     for(const file of received){
      const b=await readFile(await file.path());
      if(kind==='midi'){assert.equal(b.subarray(0,4).toString(),'MThd');assert.ok(b.length>22);}
      else{
       assert.equal(b.subarray(0,4).toString(),'RIFF');assert.equal(b.subarray(8,12).toString(),'WAVE');
       assert.equal(b.readUInt16LE(34),24,'expected 24-bit PCM');assert.equal(b.readUInt32LE(40),b.length-44);
       assert.ok(b.subarray(44).some(v=>v!==0),'silent export '+action);
      }
      files.push({action,filename:file.suggestedFilename(),bytes:b.length});
     }
    });
   }finally{page.off('download',collect);}
  };
  await download('#st-export-midi','export-midi','midi',1,()=>document.querySelector('#st-status')?.textContent?.startsWith('Exported SMF'));
  await download('[data-st-action="export-shared-wav"]','export-shared-wav','wav',1,()=>document.querySelector('#st-status')?.textContent?.startsWith('Mix WAV'));
  await download('#st-export-wav','export-wav','wav',1,()=>document.querySelector('#st-status')?.textContent?.startsWith('Mix WAV'));
  await download('#st-export-stems','export-stems','wav',2,()=>document.querySelector('#st-status')?.textContent?.startsWith('Exported 2 stems'));
  await tap('#st-rec-btn','record',recordingReady);
  await note('a');await tap('#st-stop-btn','stop',stopped);
  await verifyTake(0);
  await download('#st-export-live','export-live','wav',1,()=>document.querySelector('#st-status')?.textContent?.startsWith('Live WAV'));
  console.log('MOWJ_EXPORT_EVIDENCE',JSON.stringify({browser:browserName,files}));
 }
 if(group==='project-lifecycle'){
  await tap('#st-save-btn','save-project',()=>document.querySelector('#st-save-state')?.textContent?.trim()==='Saved');
  const original=await page.evaluate(()=>SY1_STUDIO.engine.getProjectId());
  const open=()=>!!document.querySelector('#st-open-drawer');
  const nameDialog=()=>!!document.querySelector('#st-project-name-dialog');
  const confirmName=async(name)=>{await page.locator('#st-project-name-modal-input').fill(name);await tap('#st-project-name-confirm-btn','confirm-project-name-modal',()=>!document.querySelector('#st-project-name-dialog'));};
  const item=(action,id)=>'[data-st-action="'+action+'"][data-project-id="'+id+'"]';
  await tap('#st-open-btn','toggle-open-drawer',open);
  await tap(item('duplicate-saved-project',original),'duplicate-saved-project',nameDialog);
  await confirmName('Disposable saved copy');
  await wait(()=>[...document.querySelectorAll('.st-drawer-item-title')].some(x=>x.textContent.includes('Disposable saved copy')));
  const copy=await page.evaluate(()=>[...document.querySelectorAll('.st-drawer-item[data-project-id]')].find(x=>x.textContent.includes('Disposable saved copy')).dataset.projectId);
  assert.notEqual(copy,original);
  await tap(item('rename-saved-project',copy),'rename-saved-project',nameDialog);
  await confirmName('Renamed disposable copy');
  await wait(id=>document.querySelector('.st-drawer-item[data-project-id="'+id+'"]')?.textContent.includes('Renamed disposable copy'),copy);
  await tap(item('delete-saved-project',copy),'delete-saved-project',()=>!!document.querySelector('#st-delete-project-dialog'));
  await tap('#st-delete-project-confirm-btn','confirm-delete-project',id=>!document.querySelector('.st-drawer-item[data-project-id="'+id+'"]'),copy);
  assert.ok(await page.evaluate(async({original,copy})=>{const [a,b]=await Promise.all([SY1_STUDIO.storage.loadProject(original),SY1_STUDIO.storage.loadProject(copy)]);return a.ok&&a.data?.id===original&&b.ok&&!b.data;},{original,copy}));
  await page.evaluate(()=>SY1_STUDIO.engine.setBpm(133));
  await wait(()=>document.querySelector('#st-save-state')?.textContent?.trim()==='Unsaved');
  await tap('#st-new-project-btn','new-project',()=>!!document.querySelector('#st-unsaved-dialog'));
  await tap('#st-unsaved-cancel-btn','cancel-unsaved-action',id=>!document.querySelector('#st-unsaved-dialog')&&SY1_STUDIO.engine.getProjectId()===id,original);
  await tap('#st-new-project-btn','new-project',()=>!!document.querySelector('#st-unsaved-dialog'));
  await tap('#st-unsaved-save-btn','save-and-continue-action',nameDialog);
  assert.ok(await page.evaluate(async id=>(await SY1_STUDIO.storage.loadProject(id)).data?.bpm===133,original));
  await page.locator('#st-project-name-modal-input').fill('New disposable session');
  await tap('#st-project-name-confirm-btn','confirm-project-name-modal',id=>SY1_STUDIO.engine.getProjectId()!==id&&SY1_STUDIO.engine.getProjectName()==='New disposable session'&&!document.querySelector('#st-open-drawer'),original);
  await tap('#st-open-btn','toggle-open-drawer',open);
  await page.evaluate(()=>SY1_STUDIO.engine.setBpm(147));
  await wait(()=>document.querySelector('#st-save-state')?.textContent?.trim()==='Unsaved');
  await tap(item('open-saved-project',original),'open-saved-project',()=>!!document.querySelector('#st-unsaved-dialog'));
  await tap('#st-unsaved-discard-btn','discard-unsaved-action',id=>SY1_STUDIO.engine.getProjectId()===id&&SY1_STUDIO.engine.getBpm()===133,original);
  await tap('#st-open-btn','toggle-open-drawer',open);
  await tap('[data-st-action="restore-autosave"]','restore-autosave',()=>document.querySelector('#st-status')?.textContent?.startsWith('Recovered '));
 }

 if(group==='recovery-integrity'){
  // Hold a real named save at its persistence boundary and exercise concurrent callers.
  const coordinated=await page.evaluate(async()=>{
   const {engine,storage,saveProject}=SY1_STUDIO;
   const original=storage.saveProject.bind(storage);
   let release,entered,attempts=0;
   const gate=new Promise(r=>release=r), started=new Promise(r=>entered=r);
   storage.saveProject=async(...args)=>{attempts++;entered();await gate;return original(...args);};
   try{
    const first=saveProject();await started;
    const second=saveProject();
    engine.setBpm(137);
    release();
    const outcomes=await Promise.all([first,second]);
    return {outcomes,attempts,bpm:engine.getBpm()};
   }finally{release();storage.saveProject=original;}
  });
  assert.deepEqual(coordinated,{outcomes:[false,false],attempts:1,bpm:137});
  await wait(()=>document.querySelector('#st-save-state')?.textContent?.trim()==='Unsaved');
  await tap('#st-save-btn','save-project',()=>document.querySelector('#st-save-state')?.textContent?.trim()==='Saved');
  assert.equal(await page.evaluate(async()=>{
   const {engine,storage}=SY1_STUDIO;return (await storage.loadProject(engine.getProjectId())).data?.bpm;
  }),137);
  // Two real database connections observe the same initial recovery generation.
  const second=await context.newPage();
  await second.goto(base);
  await second.waitForFunction(()=>!!window.SY1_STUDIO);
  await second.evaluate(()=>SY1_STUDIO.ready);
  const initial=await page.evaluate(()=>SY1_STUDIO.storage.loadAutosave());
  assert.ok(initial.ok);
  const firstWrite=await page.evaluate(async()=>{
   const {engine,storage}=SY1_STUDIO;
   return storage.saveAutosave({...engine.exportProject(),name:'Owning tab'});
  });
  assert.ok(firstWrite.ok,JSON.stringify(firstWrite));
  const staleWrite=await second.evaluate(async()=>{
   const {engine,storage}=SY1_STUDIO;
   await storage.loadAutosave();
   return storage.saveAutosave({...engine.exportProject(),name:'Stale tab'});
  });
  assert.equal(staleWrite.kind,'conflict');
  await second.close();
  assert.equal((await page.evaluate(()=>SY1_STUDIO.storage.loadAutosave())).data.project.name,'Owning tab');
  const rejected=await page.evaluate(()=>SY1_STUDIO.storage.saveAutosave(SY1_STUDIO.engine.exportProject(),()=>false));
  assert.equal(rejected.kind,'stale');

  // Corrupt the slot through the actual IndexedDB record, then exercise the
  // public recovery controls after a new load.
  await page.evaluate(()=>new Promise((resolve,reject)=>{
   const open=indexedDB.open('mowj-ipad-preview-db');
   open.onerror=()=>reject(open.error);
   open.onsuccess=()=>{
    const db=open.result,tx=db.transaction('autosave','readwrite');
    tx.oncomplete=()=>{db.close();resolve();};
    tx.onabort=()=>reject(tx.error);
    tx.objectStore('autosave').put({slot:'latest',updatedAt:42,project:{name:'Damaged recovery payload'}});
   };
  }));
  await page.reload();
  await page.waitForFunction(()=>!!window.SY1_STUDIO);
  await page.evaluate(()=>SY1_STUDIO.ready);
  await page.evaluate(()=>SY1_STUDIO.open());
  await page.locator('#st-open-btn').tap();
  const file=page.waitForEvent('download');
  await tap('[data-st-action="export-corrupted-autosave"]','export-corrupted-autosave',()=>true,undefined,async()=>{
   const download=await file;
   const payload=JSON.parse(await readFile(await download.path(),'utf8'));
   assert.equal(payload.project.name,'Damaged recovery payload');
  });
  page.once('dialog',dialog=>dialog.dismiss());
  await page.locator('[data-st-action="discard-corrupted-autosave"]').tap();
  assert.equal((await page.evaluate(()=>SY1_STUDIO.storage.loadAutosave())).kind,'corrupt');
  page.once('dialog',dialog=>dialog.accept());
  await tap('[data-st-action="discard-corrupted-autosave"]','discard-corrupted-autosave',
   ()=>document.querySelector('#st-status')?.textContent==='Corrupted autosave discarded');
  assert.deepEqual(await page.evaluate(()=>SY1_STUDIO.storage.loadAutosave()),{ok:true,data:null});
 }

 if(group==='arp-close'){
  await tap('#st-tab-instrument','open-track-instrument',()=>document.querySelector('#sy1-panel').dataset.studioInstrument==='true');
  await page.locator('#kb-arp').tap();
  await wait(()=>!!document.querySelector('.st-arp-pop')&&document.querySelector('#kb-arp').getAttribute('aria-expanded')==='true');
  const before=await page.evaluate(()=>JSON.stringify(SY1_STUDIO.engine.getFocusedTrack().patch));
  await tap('[data-st-action="close-arp"]','close-arp',before=>!document.querySelector('.st-arp-pop')&&document.querySelector('#kb-arp').getAttribute('aria-expanded')==='false'&&JSON.stringify(SY1_STUDIO.engine.getFocusedTrack().patch)===before,before);
  await page.locator('#kb-arp').tap();
  await wait(()=>!!document.querySelector('.st-arp-pop'));
  await tap('[data-st-action="close-arp"]','close-arp',()=>!document.querySelector('.st-arp-pop'));
 }
 if(group==='bushehr-pads'){
  await page.evaluate(()=>{
   const e=SY1_STUDIO.engine;e.setTrackMachine('control-lead','bushehr');e.setFocusedTrack('control-lead');e.setTrackMute('control-backing',true);
   // An empty *track* intentionally auto-records the selected drum pattern.
   // An existing silent MIDI region requests manual overdub instead.
   // Retain the factory pattern, and never disable renderer MIDI capture.
   e.setBars(16);
   e.regions.create('control-lead',0);
   if(e.getTrack('control-lead').events.length!==0||e.regions.regions('control-lead').length!==1)
    throw Error('Manual pad fixture must contain one silent MIDI region');
  });
  const expected={kick:36,rim:37,snare:38,clap:39,ch:42,tom:45,oh:46,bell:56};
  await tap('#st-rec-btn','record',recordingReady);
  assert.deepEqual(await page.evaluate(()=>{
   const e=SY1_STUDIO.engine;return {pattern:e.isLiveDrumEnabled('control-lead'),events:e.getTrack('control-lead').events.length};
  }),{pattern:false,events:0},'Manual pad take unexpectedly started automatic pattern recording');
  await tap('#st-tab-instrument','open-track-instrument',()=>document.querySelector('#sy1-panel .synth-panel')?.dataset.machine==='bushehr');
  await tap('[data-st-action="inst-page"][data-st-page="sound"]','inst-page',()=>document.querySelector('#sy1-panel .synth-panel').dataset.page==='sound');
  for(const [voice,midi] of Object.entries(expected)){
   const selector='[data-st-action="drum-audition"][data-st-drum-voice="'+voice+'"]';
   await tap(selector,'drum-audition',({voice,midi})=>{
    const e=SY1_STUDIO.engine,t=e.getTrack('control-lead');
    return document.querySelector('[data-st-action="drum-audition"][data-st-drum-voice="'+voice+'"]')?.getAttribute('aria-pressed')==='true'&&
      t.events.filter(x=>x.type==='noteOn'&&x.midi===midi).length===1&&
      t.events.filter(x=>x.type==='noteOff'&&x.midi===midi).length===1;
   },{voice,midi});
  }
  await tap('#st-inst-back-btn','close-track-instrument',()=>!document.querySelector('#sy1-studio').hidden);
  await tap('#st-stop-btn','stop',stopped);
  const evidence=await page.evaluate(async()=>{
    const e=SY1_STUDIO.engine,t=e.getLastLiveTake(),events=e.getTrack('control-lead').events;
    const bytes=new Uint8Array(await t.wav.arrayBuffer());
    return {hits:events.filter(x=>x.type==='noteOn').map(x=>x.midi),releases:events.filter(x=>x.type==='noteOff').map(x=>x.midi),frames:t.frames,bytes:bytes.length,nonzero:bytes.subarray(44).some(b=>b!==0),warning:e.getTransportSnapshot().liveRecWarning};
  });
  assert.deepEqual(evidence.hits.sort((a,b)=>a-b),Object.values(expected).sort((a,b)=>a-b),'wrong or duplicate drum MIDI');
  assert.deepEqual(evidence.releases.sort((a,b)=>a-b),Object.values(expected).sort((a,b)=>a-b),'missing or duplicate drum note releases');
  assert.ok(evidence.nonzero&&evidence.frames>0&&evidence.bytes>44);assert.equal(evidence.warning,'');
  console.log('MOWJ_BUSHEHR_PAD_EVIDENCE',JSON.stringify({browser:browserName,...evidence}));
 }
 if(group==='kit-library'){
  await page.evaluate(()=>{const e=SY1_STUDIO.engine;e.setTrackMachine('control-lead','bushehr');e.setFocusedTrack('control-lead');});
  await tap('#st-tab-instrument','open-track-instrument',()=>document.querySelector('#sy1-panel .synth-panel')?.dataset.machine==='bushehr');
  const nativeTap=async(selector,expect,arg)=>{
   const loc=page.locator(selector).filter({visible:true}).first();
   await loc.tap();await wait(expect,arg);
  };
  await nativeTap('#preset-btn',()=>!!document.querySelector('.lib-pop'));
  await nativeTap('[data-lib-tab="kits"]',()=>document.querySelector('[data-lib-tab="kits"]')?.getAttribute('aria-selected')==='true');
  const before=await page.evaluate(()=>SY1_STUDIO.engine.getFocusedTrack().presetId);
  const kit=await page.locator('[data-lib-pick]').filter({visible:true}).evaluateAll((els,before)=>els.map(x=>x.dataset.libPick).find(id=>'kit:'+id!==before),before);
  assert.ok(kit);
  await nativeTap('[data-lib-pick="'+kit+'"]',kit=>SY1_STUDIO.engine.getFocusedTrack().presetId==='kit:'+kit,kit);
  await nativeTap('[data-lib-close]',()=>!document.querySelector('.lib-pop'));
  await tap('#st-inst-back-btn','close-track-instrument',()=>!document.querySelector('#sy1-studio').hidden);
  console.log('MOWJ_KIT_LIBRARY_EVIDENCE',JSON.stringify({browser:browserName,before,selected:'kit:'+kit}));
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
     recorderRegistrationAudit:window.recorderRegistrationAudit,workletAudit:window.workletAudit,
     focusedEvents:SY1_STUDIO?.engine.getFocusedTrack().events.slice(0,128),
     livePattern:SY1_STUDIO?.engine.isLiveDrumEnabled(SY1_STUDIO.engine.getFocusedTrack().id),
     pads:[...document.querySelectorAll('[data-st-action="drum-audition"]')].map(e=>({voice:e.dataset.stDrumVoice,pressed:e.getAttribute('aria-pressed')})),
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
 for(const group of plannedGroups)await runGroup(group);
}finally{
 console.log('MOWJ_CONTROL_ACCEPTANCE',JSON.stringify({browser:browserName,complete:groups.length===plannedGroups.length&&groups.every(g=>g.passed),handlers:inventory.length,groups,verifiedTrustedActions:[...covered].sort(),notVerifiedByThisSuite:inventory.filter(a=>!covered.has(a)),unrenderedHandlers:unrendered,unverifiedRendered:inventory.filter(a=>!covered.has(a)&&!unrendered.includes(a)),results}));
 await browser.close();
}
assert.ok(groups.length===plannedGroups.length&&groups.every(g=>g.passed),'One or more independent Studio control groups failed');
assert.deepEqual(inventory.filter(a=>!covered.has(a)).sort(),[...unrendered].sort(),'Rendered handler coverage incomplete');
