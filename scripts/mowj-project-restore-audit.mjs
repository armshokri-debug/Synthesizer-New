import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {writeFile} from 'node:fs/promises';
const {chromium,webkit,devices}=createRequire(import.meta.url)(process.env.PW_ROOT);
const name=process.env.BROWSER==='webkit'?'webkit':'chromium';
const url=new URL(process.argv[2]??'http://127.0.0.1:4178/ipad/');
const expectedRevision=process.env.MOWJ_EXPECT_REVISION;
const browser=await (name==='webkit'?webkit:chromium).launch({headless:true});
const results=[];
const allScenarios=[
 {label:'small-immediate-play',tracks:1,bars:8,notesPerBar:4,action:'play',waitReady:false},
 {label:'dense-immediate-play',tracks:4,bars:32,notesPerBar:16,action:'play',waitReady:false},
 {label:'dense-prepared-play',tracks:4,bars:32,notesPerBar:16,action:'play',waitReady:true},
 {label:'dense-immediate-record',tracks:4,bars:32,notesPerBar:16,action:'record',waitReady:false},
 {label:'dense-prepared-record',tracks:4,bars:32,notesPerBar:16,action:'record',waitReady:true},
 {label:'delayed-storage-race',tracks:4,bars:32,notesPerBar:16,action:'play',waitReady:false,delay:1500}
];
const measured = Number(process.env.MOWJ_RESTORE_REPETITIONS ?? 0);
assert.ok(Number.isInteger(measured) && (measured === 0 || measured >= 30));
const scenarios = measured ? allScenarios.filter(s =>
 s.label === 'dense-immediate-play' || s.label === 'dense-immediate-record') : allScenarios;
const warmups = measured ? 2 : 0;
const queue = Array.from({length: measured + warmups || 1}, (_, repetition) =>
 scenarios.map(scenario => ({scenario, repetition, warmup: repetition < warmups}))).flat();
const clean=p=>{const {savedAt,...rest}=p;return rest;};
for(const {scenario,repetition,warmup} of queue){
 const context=await browser.newContext({...devices['iPad Pro 11'],viewport:{width:1194,height:834}});
 const evidence={browser:name,revision:expectedRevision,scenario,repetition,warmup,passed:false};
 let page;
 try{
  // Use real stored project data, not a post-reload loadProject() fixture.
  page=await context.newPage();
  const version=await context.request.get(new URL('source-commit.txt',url).href);
  assert.ok(version.ok());assert.equal((await version.text()).trim(),expectedRevision);
  await page.goto(new URL('?startupProfile=1',url).href);await page.waitForFunction(()=>!!window.SY1_STUDIO);
  const saved=await page.evaluate(async sc=>{
   const {engine:e,storage,ready}=SY1_STUDIO;await ready;
   const p=e.exportProject(),first=p.tracks[0];
   const tracks=Array.from({length:sc.tracks},(_,i)=>{
    const t=structuredClone(first),events=[];
    for(let b=0;b<sc.bars;b++)for(let n=0;n<sc.notesPerBar;n++){
     const tick=b*1920+n*(1920/sc.notesPerBar),midi=48+i*4+n%5;
     events.push({type:'noteOn',tick,midi,velocity:.65},{type:'noteOff',tick:tick+60,midi});
    }
    return {...t,id:'restore-'+i,name:'Restored track '+i,regions:undefined,events,volume:.28,pan:i===0?0:(i%2?.2:-.2),armed:i===0,mute:false,solo:false,midiChannel:0,freezeMode:'live'};
   });
   await e.loadProject({...p,id:'persisted-'+sc.label,name:'Saved '+sc.label,bpm:123,bars:sc.bars,loopEnabled:false,loopStartBar:1,loopEndBar:sc.bars,tracks,focusedTrackId:'restore-0',recordingSettings:{metronome:false,countIn:false,clickVolume:.25,mode:'overdub'}});
   for(const t of e.getTracks()){e.setTrackMachine(t.id,'tabriz');t.setParam('arpOn','off');t.setParam('hold','off');}
   const snapshot=e.exportProject();
   const a=await storage.saveProject(snapshot),b=await storage.saveAutosave(snapshot);
   if(!a.ok||!b.ok)throw Error('fixture persistence failed');
   const c=await storage.loadAutosave();if(!c.ok||!c.data)throw Error('fixture readback failed');
   return snapshot;
  },scenario);
  // New document with same browser storage; instrumentation starts before app scripts.
  await page.addInitScript(({delay,expectedId})=>{
   window.restoreAudit={taps:[],faults:[],contexts:[],idb:[],openedAt:null,hydratedAt:null,hydrated:false,readyResult:null,longTasks:[],earlyInteractive:false,earlySamples:[]};
   const a=restoreAudit;
   try{new PerformanceObserver(list=>{for(const t of list.getEntries())a.longTasks.push({start:t.startTime,duration:t.duration});}).observe({type:'longtask',buffered:true});}catch{}
   const orig=window.AudioContext||window.webkitAudioContext;
   if(orig){
    const wrapped=new Proxy(orig,{construct(t,args,n){
     const c=Reflect.construct(t,args,n),entry={created:performance.now(),resumes:[],modules:[]};a.contexts.push(entry);
     const resume=c.resume;Object.defineProperty(c,'resume',{configurable:true,value:function(...args){entry.resumes.push({at:performance.now(),active:navigator.userActivation?.isActive??null});return Reflect.apply(resume,this,args);}});
     const w=c.audioWorklet;if(w){const add=w.addModule;Object.defineProperty(w,'addModule',{configurable:true,value:function(url,...opts){const m={url:String(url),start:performance.now(),end:null,ok:null};entry.modules.push(m);return Reflect.apply(add,this,[url,...opts]).then(v=>{m.end=performance.now();m.ok=true;return v;},e=>{m.end=performance.now();m.ok=false;throw e;});}});}
     return c;
    }});
    if(window.AudioContext)window.AudioContext=wrapped;else window.webkitAudioContext=wrapped;
   }
   // Only the explicit race scenario delays the completion callback of the
   // first actual autosave read. It never changes the stored result.
   const descriptor=Object.getOwnPropertyDescriptor(IDBTransaction.prototype,'oncomplete');
   if(delay&&(!descriptor?.set||!descriptor.configurable))throw Error('Cannot instrument IDB transaction completion');
   if(descriptor?.set&&descriptor.configurable){
    let delayed=false;let releaseRead=null;
    document.addEventListener('pointerup',e=>{
     if(e.isTrusted&&e.target.closest?.('#open-studio-btn')&&releaseRead){
      const release=releaseRead;releaseRead=null;setTimeout(release,delay);
     }
    },true);
    Object.defineProperty(IDBTransaction.prototype,'oncomplete',{...descriptor,set(fn){
     const tx=this,autosave=tx.mode==='readonly'&&tx.objectStoreNames.contains('autosave');
     if(!autosave||typeof fn!=='function')return descriptor.set.call(tx,fn);
     const begin=performance.now();
     return descriptor.set.call(tx,function(event){
      const entry={begin,complete:performance.now(),delivered:null,delayed:!!delay&&!delayed};a.idb.push(entry);
      const finish=()=>{entry.delivered=performance.now();fn.call(tx,event);};
      if(entry.delayed){
       delayed=true;let done=false;
       const release=()=>{if(done)return;done=true;finish();};
       releaseRead=release;
       // If the actual gesture preceded the IDB callback, still delay it.
       if(a.taps.some(x=>x.id==='open-studio-btn'&&x.trusted))setTimeout(release,delay);
       else setTimeout(release,10000);
      }else finish();
     });
    }});
   }
   document.addEventListener('pointerup',e=>{
    const b=e.target.closest?.('#open-studio-btn,#st-play-btn,#st-rec-btn,#st-stop-btn');
    if(b)a.taps.push({id:b.id,at:performance.now(),trusted:e.isTrusted,hydrated:a.hydrated,project:window.SY1_STUDIO?.engine.getProjectId(),standby:window.SY1_STUDIO?.engine.isSharedStandbyReady()});
   },true);
   window.addEventListener('sy1-studio-take-error',e=>a.faults.push(String(e.detail)));
   window.addEventListener('unhandledrejection',e=>a.faults.push(String(e.reason)));
   let attached=false;
   const observe=()=>{
    const api=window.SY1_STUDIO;
    if(api&&!attached){attached=true;Promise.resolve(api.ready).then(v=>{a.hydrated=true;a.readyResult=v;a.hydratedAt=performance.now();},e=>a.faults.push(String(e)));}
    if(a.openedAt===null&&api?.isOpen())a.openedAt=performance.now();
    if(api?.isOpen()&&api.engine.getProjectId()!==expectedId&&document.querySelector('#st-play-btn:not(:disabled)')){
     if(!a.earlyInteractive)a.earlySamples.push({at:performance.now(),project:api.engine.getProjectId()});
     a.earlyInteractive=true;
    }
   };
   const tick=()=>{observe();requestAnimationFrame(tick);};
   requestAnimationFrame(tick);
   new MutationObserver(observe).observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:['disabled','hidden']});
  },{delay:scenario.delay??0,expectedId:saved.id});
  const errors=[];page.on('pageerror',e=>errors.push(String(e)));
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>!!window.SY1_STUDIO);
  // Actual normal Studio opening gesture, rather than a programmatic open.
  await page.locator('#open-studio-btn').tap({timeout:8000});
  await page.waitForFunction(()=>restoreAudit.openedAt!==null,undefined,{timeout:15000});
  evidence.open=await page.evaluate(()=>({audit:restoreAudit,project:SY1_STUDIO.engine.getProjectId(),active:SY1_STUDIO.isOpen()}));
  if(scenario.delay){
   // Capture whether an interactive old/default project is exposed while
   // storage is still pending. Do not actually record into the wrong project.
   evidence.earlyInteractive=await page.evaluate(()=>restoreAudit.earlyInteractive);
   await page.waitForFunction(()=>restoreAudit.hydrated,undefined,{timeout:15000});
  }
  if(scenario.waitReady){
   await page.waitForFunction(()=>restoreAudit.hydrated&&SY1_STUDIO.engine.isSharedStandbyReady(),undefined,{timeout:20000});
  }
  const action=scenario.action==='record'?'#st-rec-btn':'#st-play-btn';
  evidence.before=await page.evaluate(()=>({hydrated:restoreAudit.hydrated,project:SY1_STUDIO.engine.getProjectId(),standby:SY1_STUDIO.engine.isSharedStandbyReady(),preparation:SY1_STUDIO.engine.getProjectPreparationState?.(),at:performance.now()}));
  await page.locator(action).tap({timeout:8000});
  await page.waitForFunction(action=>{
   const e=SY1_STUDIO.engine;
   return e.isPlaying()&&!e.getTransportPending()&&e.getSharedStartDiagnostics()?.firstPcmMs!=null&&e.getSharedAudioDiagnostics()?.outputPeak>0&&
    (action!=='record'||e.isRecording()&&e.recorder?.firstFrame!=null);
  },scenario.action,{timeout:20000});
  const after=await page.evaluate(()=>({audit:restoreAudit,start:SY1_STUDIO.engine.getSharedStartDiagnostics(),project:SY1_STUDIO.engine.exportProject(),state:SY1_STUDIO.engine.getTransportSnapshot(),origin:performance.timeOrigin,observed:performance.now(),
   audio:SY1_STUDIO.engine.getSharedAudioDiagnostics(),
   heapUsedBytes:performance.memory?.usedJSHeapSize??null}));
  const tap=after.audit.taps.find(x=>x.id===action.slice(1));assert.ok(tap?.trusted);
  evidence.after={...after,project:undefined};
  evidence.tapToPCM=Number.isFinite(after.start?.trace?.requestEpochMs)?Math.max(0,after.start.trace.requestEpochMs-after.origin-tap.at)+after.start.firstPcmMs:after.start.firstPcmMs;
  evidence.tapToObserved=after.observed-tap.at;
  const openTap=after.audit.taps.find(x=>x.id==='open-studio-btn');
  evidence.openToRendered=evidence.tapToPCM+tap.at-openTap.at;
  evidence.openToObserved=after.observed-openTap.at;
  evidence.navigationToRendered=evidence.tapToPCM+tap.at;
  evidence.preparationWait=tap.at-evidence.before.at;
  evidence.firstPCMMeasurement=Number.isFinite(after.start?.trace?.requestEpochMs)?'gesture-to-rendered':'handler-to-rendered';
  assert.equal(after.project.id,saved.id,'wrong project played');
  if(scenario.action==='record'){
   await page.keyboard.down('a');await page.waitForTimeout(140);await page.keyboard.up('a');
   await page.waitForFunction(n=>SY1_STUDIO.engine.getTrack('restore-0').events.length>n,saved.tracks[0].events.length,{timeout:5000});
  }
  await page.locator('#st-stop-btn').tap();
  await page.waitForFunction(()=>!SY1_STUDIO.engine.isPlaying()&&!SY1_STUDIO.engine.getTransportPending(),undefined,{timeout:15000});
  if(scenario.action==='play')assert.deepEqual(clean(after.project),clean(saved),'restored project contents changed before playback');
  else{
   const take=await page.evaluate(async()=>{const t=SY1_STUDIO.engine.getLastLiveTake();return t&&{frames:t.frames,nonzero:new Uint8Array(await t.wav.arrayBuffer()).subarray(44).some(b=>b!==0)};});
   assert.ok(take?.frames>0&&take.nonzero,'no real recorded audio');evidence.take=take;
  }
  assert.deepEqual(errors,[]);assert.deepEqual(after.audit.faults,[]);
  if(scenario.delay){
   assert.ok(after.audit.idb.some(x=>x.delayed),'race injection not exercised');
   const open=after.audit.taps.find(x=>x.id==='open-studio-btn');
   assert.ok(open?.trusted&&!open.hydrated,'trusted open must occur while restore is pending');
   evidence.earlyInteractive=after.audit.earlyInteractive;
   assert.equal(evidence.earlyInteractive,false,'transport exposed before project hydration');
  }
  evidence.passed=true;
 }catch(error){evidence.error=String(error);try{evidence.failure=await page?.evaluate(()=>({audit:window.restoreAudit,state:window.SY1_STUDIO?.engine.getTransportSnapshot(),status:document.querySelector('#st-status')?.textContent}));}catch{}}
 finally{results.push(evidence);console.log('MOWJ_RESTORE_EVIDENCE',JSON.stringify(evidence));await context.close();}
}
await browser.close();
const summarize = values => {
 const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b);
 if(!sorted.length)return null;
 const percentile=p=>sorted[Math.ceil(p*sorted.length)-1];
 return {n:sorted.length,p50:percentile(.5),p95:percentile(.95),worst:sorted.at(-1)};
};
const summary=Object.fromEntries(scenarios.map(s=>{
 const rows=results.filter(r=>r.scenario.label===s.label&&!r.warmup);
 return [s.label,{
  failed:rows.filter(r=>!r.passed).length,
  openToRendered:summarize(rows.map(r=>r.openToRendered)),
  tapToPCM:summarize(rows.map(r=>r.tapToPCM)),
  frameGaps:summarize(rows.map(r=>r.after?.audio?.frameGaps)),
  renderLoad:summarize(rows.map(r=>r.after?.audio?.renderLoad)),
  heapUsedBytes:summarize(rows.map(r=>r.after?.heapUsedBytes)),
  longTaskMs:summarize(rows.filter(r=>r.after).map(r=>r.after.audit.longTasks.reduce((ms,t)=>ms+t.duration,0)))
 }];
}));
await writeFile(process.env.REPORT_PATH??'project-restore-'+name+'.json',JSON.stringify({browser:name,revision:expectedRevision,summary,results},null,2));
assert.ok(results.every(x=>x.passed),'Saved-project lifecycle qualification failed; inspect full evidence');
