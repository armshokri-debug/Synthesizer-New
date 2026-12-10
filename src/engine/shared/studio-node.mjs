import {createStudioPager} from './studio-pager.mjs';
import {MAX_WEB_LIVE,StudioFreezeCoordinator,createFreezeWorkerClient,planStudioFreeze} from './studio-freeze-plan.mjs';
// Explicit experimental entry point; normal V12 WebAudio is not changed.
// Resolve relative to the deployed document (including GitHub Pages subpaths).
export function sharedStudioBase(base='./shared-studio/', documentURL=globalThis.document?.baseURI??globalThis.location?.href){
  if(!documentURL)throw Error('Shared Studio asset base requires a document URL');
  const url=new URL(base,documentURL);
  if(!url.pathname.endsWith('/'))url.pathname+='/';
  return url.href;
}
const compiledModules = new Map();
const workletModules = new WeakMap();
const preparationCaches = new WeakMap();
export const STUDIO_INITIAL_QUALIFICATION_TTL_MS = 60000;
const BUDGET_TTL_MS = STUDIO_INITIAL_QUALIFICATION_TTL_MS;
function preparationCache(context,base) {
  let entries=preparationCaches.get(context);
  if(!entries){entries=new Map();preparationCaches.set(context,entries);}
  let entry=entries.get(base);
  if(!entry){entry={tables:undefined,qualification:null,epoch:0};entries.set(base,entry);}
  return entry;
}

function loadModule(base,name='studio.wasm') {
  const url=base+name;
  if(!compiledModules.has(url)){
    const loading=(async()=>{
      const response=await fetch(url);
      if(!response.ok)throw Error(`WASM fetch failed: ${response.status}`);
      return WebAssembly.compile(await response.arrayBuffer());
    })().catch(error=>{compiledModules.delete(url);throw error;});
    compiledModules.set(url,loading);
  }
  return compiledModules.get(url);
}

function loadWorklet(context,url){
  let modules=workletModules.get(context);
  if(!modules){modules=new Map();workletModules.set(context,modules);}
  if(!modules.has(url)){
    // Start immediately and share the same in-flight registration. A failed
    // request is not a permanent cache entry.
    const pending=Promise.resolve().then(()=>context.audioWorklet.addModule(url))
      .catch(error=>{if(modules.get(url)===pending)modules.delete(url);throw error;});
    modules.set(url,pending);
  }
  return modules.get(url);
}
/** Register the processor on an existing context; never construct or resume one. */
export async function prepareStudioWorklet(context,base='./shared-studio/'){
  if(!context||context.state==='closed'||!context.audioWorklet)
    throw Error('AudioContext unavailable for Studio worklet registration');
  await loadWorklet(context,sharedStudioBase(base)+'studio-worklet.mjs');
}
async function loadSharedModules(base){
  const modules=await Promise.all(['studio-shared-prepare.wasm','studio-shared-attach.wasm'].map(name=>loadModule(base,name)));
  const stamps=modules.map(m=>WebAssembly.Module.customSections(m,'mowj.shared.v1'));
  if(stamps.some(parts=>parts.length!==1||parts[0].byteLength!==33))throw Error('Missing Studio shared module identity');
  const [prepare,attach]=stamps.map(parts=>new Uint8Array(parts[0]));
  if(prepare[0]!==0||attach[0]!==1||!prepare.subarray(1).every((byte,index)=>byte===attach[index+1]))
    throw Error('Studio shared module revisions do not match');
  return modules;
}
// One unclaimed preparation Worker per module URL. It never owns a graph,
// audio context or qualification: those remain specific to the playback session.
const warmWorkers=new Map();
const WORKER_WARMUP_TIMEOUT_MS=10000, WORKER_IDLE_TTL_MS=60000;
function warmStudioWorker(base,signal){
  if(signal?.aborted||typeof Worker!=='function')return Promise.resolve();
  const prior=warmWorkers.get(base);
  if(prior)return prior.ready.then(()=>{});
  const entry={worker:null,claimed:false,cancelled:false,ready:null,idleTimer:null,deadline:null};
  const detach=()=>signal?.removeEventListener('abort',cancel);
  const cancel=()=>{
    if(entry.cancelled)return;
    entry.cancelled=true;
    if(warmWorkers.get(base)===entry)warmWorkers.delete(base);
    clearTimeout(entry.deadline);clearTimeout(entry.idleTimer);detach();
    entry.worker?.dispose();
  };
  entry.claim=()=>{
    entry.claimed=true;detach();clearTimeout(entry.idleTimer);
    if(warmWorkers.get(base)===entry)warmWorkers.delete(base);
  };
  warmWorkers.set(base,entry);
  signal?.addEventListener('abort',cancel,{once:true});
  entry.deadline=setTimeout(cancel,WORKER_WARMUP_TIMEOUT_MS);
  entry.ready=(async()=>{
    const module=await loadModule(base);
    if(entry.cancelled)throw Error('Studio Worker warmup cancelled');
    entry.worker=createFreezeWorkerClient(module,base+'studio-freeze-worker.mjs');
    const tables=await entry.worker.tables();
    if(entry.cancelled||!entry.worker.available||!(tables instanceof ArrayBuffer)||!tables.byteLength)
      throw Error('Studio Worker warmup failed');
    return {worker:entry.worker,tables};
  })();
  entry.ready.then(()=>{
    clearTimeout(entry.deadline);
    if(!entry.claimed&&!entry.cancelled)entry.idleTimer=setTimeout(cancel,WORKER_IDLE_TTL_MS);
  },cancel);
  return entry.ready.then(()=>{});
}
async function takeWarmWorker(base){
  const entry=warmWorkers.get(base);
  if(!entry)return null;
  entry.claim();
  try{
    const prepared=await entry.ready;
    if(prepared.worker.available)return prepared;
    prepared.worker.dispose();
  }catch{/* cold path retries with a new Worker and the same qualified module */}
  return null;
}
/**
 * Prepare the renderer without creating an AudioContext or starting playback.
 * @param {string} [base]
 * @param {{sharedPreparation?: boolean, prewarmWorker?: boolean, signal?: AbortSignal}} [options]
 */
export async function prepareStudioModules(base='./shared-studio/', {sharedPreparation=false,prewarmWorker=false,signal}={}) {
  base=sharedStudioBase(base);
  const work=[loadModule(base)];
  if (sharedPreparation && globalThis.crossOriginIsolated===true && typeof SharedArrayBuffer==='function')
    work.push(loadSharedModules(base));
  if(prewarmWorker)work.push(warmStudioWorker(base,signal));
  await Promise.all(work);
}
async function constructNode(context,project,module,base,playbackOptions={},allowRunning=false,prepareShared,startupMark){
  const canPrepare=()=>context.state==='suspended'||(allowRunning&&context.state==='running');
  if(!canPrepare())throw Error('AudioContext unavailable for Studio preparation');
  startupMark?.('workletLoadStart');
  await loadWorklet(context,base+'studio-worklet.mjs');
  startupMark?.('workletLoaded');
  if(!canPrepare())throw Error('AudioContext changed state during preparation');
  const pager=createStudioPager(project,context.sampleRate,!!prepareShared);
  const initialTransport=playbackOptions.initialTransport;
  const bpm=project.tracks?.find(t=>t.frozen?.paged)?.frozen.bpm;
  const initialPages=pager?await pager.preparePosition(initialTransport??{beat:0,bpm,playing:false}):null;
  startupMark?.('initialPagesReady');
  const processorProject=pager?.processorProject??project;
  const shared=prepareShared?await prepareShared(processorProject,initialPages?.freezePages??[],pager?.sources??[]):null;
  if(!canPrepare()){shared?.dispose();throw Error('AudioContext changed state during preparation');}
  // The attachment needs routing and page descriptors only. The Worker has
  // already decoded events, instantiated instruments and copied resident PCM.
  const renderProject=shared?{
    focusedTrackIndex:processorProject.focusedTrackIndex,
    editableProject:{id:processorProject.editableProject?.id},
    tracks:processorProject.tracks.map(({trackId,midiChannel,frozen})=>({
      trackId,midiChannel,frozen:frozen?{paged:frozen.paged,frames:frozen.frames,backing:frozen.backing}:undefined
    }))
  }:processorProject;
  startupMark?.('nodeCreateStart');
  let node;
  try { node=new AudioWorkletNode(context,'sy1-shared-studio-experimental',{
    numberOfInputs:0,numberOfOutputs:playbackOptions.sequenceCapture?2:1,outputChannelCount:playbackOptions.sequenceCapture?[2,2]:[2],
    processorOptions:{...playbackOptions,module:shared?.module??module,project:renderProject,
      sharedMemory:shared?.memory,sharedOwner:shared?.owner,
      freezePages:shared?undefined:initialPages?.freezePages,pageEpoch:initialPages?.pageEpoch}
  }); }catch(error){shared?.dispose();pager?.dispose();throw error;}
  startupMark?.('nodeCreated');
  if(shared?.pagePort)node.port.postMessage({type:'sharedPagePort',port:shared.pagePort},[shared.pagePort]);
  // AudioWorklet initialization may require the context to resume; caller
  // must await ready before connecting output or issuing commands.
  let closed=false,settled=false,resolveReady,rejectReady,readyTimer;
  const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
  // The caller can attach its readiness handler after preparation; do not
  // emit an unhandled rejection if initialization fails before that point.
  ready.catch(()=>{});
  let resolveFinished;
  const finished=new Promise(resolve=>{resolveFinished=resolve;});
  const listeners=new Set();
  const notify=reason=>{for(const listener of listeners)listener(reason);};
  const fail=reason=>{
    if(closed)return;
    if(!settled){settled=true;rejectReady(Error(reason));}
    close();notify(reason);listeners.clear();
  };
  const clearReadyDeadline=()=>{clearTimeout(readyTimer);readyTimer=undefined;context.removeEventListener?.('statechange',onReadyState);};
  // Safari can defer the processor constructor until activation.
  const onReadyState=()=>{
    if(closed||settled)return;
    if(context.state==='closed'||!canPrepare())return fail('AudioContext changed state during preparation');
    if(readyTimer===undefined&&(context.state==='running'||!playbackOptions.parked))
      readyTimer=setTimeout(()=>fail('Shared Studio processor readiness timed out'),10000);
  };
  const close=()=>{
    if(closed)return;
    closed=true;clearReadyDeadline();pager?.dispose();shared?.dispose();
    // Disconnection alone is not a processor shutdown signal. The processor
    // returns false on dispose, releases its references and acknowledges.
    // Do not call native destructors during a live render callback.
    const port=node.port;
    let timer;
    const finish=()=>{clearTimeout(timer);port.onmessage=null;port.close();};
    port.onmessage=({data})=>{if(data?.type==='disposed')finish();};
    try{port.postMessage({type:'dispose'});}
    catch{finish();}
    node.disconnect();
    timer=setTimeout(finish,500);
  };
  node.port.onmessage=({data})=>{
    if(closed)return;
    if(data?.type==='ready'&&!settled){settled=true;clearReadyDeadline();resolveReady(data.setup);}
    else if(data?.type==='pagePosition'){
      startupMark?.('nodeCreated');
  if(shared?.pagePort)node.port.postMessage({type:'pageWake'});
      pager?.position(data,(m,buffers)=>node.port.postMessage(m,buffers),fail);
    }
    else if(data?.type==='rendered' && data.frames===playbackOptions.renderFrames)resolveFinished();
    else if(data?.type==='error')fail(data.reason??'Shared Studio error');
  };
  node.port.onmessageerror=()=>fail('Shared Studio message error');
  node.onprocessorerror=()=>fail('Shared Studio processor failed');
  if(playbackOptions.parked)context.addEventListener?.('statechange',onReadyState);
  onReadyState();
  let startup=initialPages;
  return {node,ready,finished,
    async preparePosition(transport){
      if(!pager)return transport;
      const installed=startup;
      startup=null;
      // The first Play from the prepared position already has its lookahead.
      // Keep that bank and epoch instead of rereading all stems at the same beat.
      if(installed&&['beat','bpm','loop','loopStart','loopEnd'].every(key=>installed[key]===transport[key]))
        return transport;
      return pager.preparePosition(transport);
    },
    onError(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    dispose(){if(!settled){settled=true;rejectReady(Error('Shared Studio disposed'));}close();listeners.clear();}
  };
}
export async function prepareSharedStudioNode(context, project, base='./shared-studio/') {
  if(context.state!=='suspended')throw Error('Suspend AudioContext before constructing experimental engine');
  base=sharedStudioBase(base);
  return constructNode(context,project,await loadModule(base),base);
}
// Scope cache to a single compiled DSP revision. No graph is auto-connected,
// and no old node is implicitly replaced. Caller owns transport and disposal.
export async function createScalableStudioSession(context,base='./shared-studio/',{
  allowRunning=false,prepareTables=true,measureCapacity=false,sharedPreparation=false,reusePreparation=false
}={},startupMark){
  const canPrepare=()=>context.state==='suspended'||(allowRunning&&context.state==='running');
  base=sharedStudioBase(base);
  // Overlap context-local module registration with WASM compilation and the
  // mandatory capacity/freeze preparation. constructNode still awaits it.
  if(canPrepare()){
    startupMark?.('workletPreloadRequested');
    void prepareStudioWorklet(context,base).catch(()=>{});
  }
  startupMark?.('moduleRequest');
  const module=await loadModule(base),coordinator=new StudioFreezeCoordinator();
  startupMark?.('moduleReady');
  // Claim the in-flight preparation exactly once. No capacity decision is
  // taken from this Worker until the session runs its existing workload probe.
  const warm=measureCapacity&&prepareTables?await takeWarmWorker(base):null;
  if(warm)startupMark?.('workerPrewarmed');
  const worker=warm?.worker??createFreezeWorkerClient(module,base+'studio-freeze-worker.mjs');
  let sharedModules;
  const cache=reusePreparation?preparationCache(context,base):null;
  let closed=false,busy=false,tables=cache?.tables??warm?.tables;
  if(cache&&tables)cache.tables=tables;
  // Qualification has a fixed lifetime and belongs to the exact workload and
  // generation. A fault invalidates both session-local and shared records.
  let localEpoch=0,localQualification=null,currentReport=null,currentQualification=null,currentProbe=null;
  const epoch=()=>cache?.epoch??localEpoch;
  const valid=(record,key)=>{
    const age=record?Date.now()-record.at:Infinity;
    return record?.key===key&&record.epoch===epoch()&&age>=0&&age<=BUDGET_TTL_MS;
  };
  const invalidatePreparation=()=>{
    ++localEpoch;
    if(cache){++cache.epoch;cache.qualification=null;}
    localQualification=null;currentReport=null;currentQualification=null;currentProbe=null;
  };
  const candidates=new Map();
  const prune=()=>{
    if(busy||closed)return;
    worker.prune(new Set([...coordinator.retainedFiles(),...Array.from(candidates.values()).flat()]));
  };
  return {
    get sampleRate(){return context.sampleRate;},
    invalidatePreparation,
    observePreparation(diagnostics,report){
      // Late diagnostics from a retired/replaced graph cannot publish a
      // qualification for the new graph, or revive an invalidated record.
      if(report!==currentReport)return;
      if(diagnostics.frameGaps||diagnostics.overFrames||
        Number.isFinite(diagnostics.renderLoad)&&diagnostics.renderLoad>40){
        invalidatePreparation();return;
      }
      if(cache&&currentQualification&&valid(currentQualification,currentQualification.key)&&
        currentQualification.budget===report.liveBudget&&
        Number.isFinite(diagnostics.renderLoad)&&diagnostics.renderLoad>=0){
        cache.qualification=currentQualification;
      }
    },
    // Requalify exactly the admitted workload, without replacing the graph.
    isPreparationCurrent(report){
      return !closed&&report===currentReport&&(!currentProbe||
        !!currentQualification&&valid(currentQualification,currentQualification.key));
    },
    async renewPreparation(report){
      if(closed||busy||!canPrepare()||report!==currentReport)return false;
      if(!currentProbe)return currentQualification===null;
      const previous=currentQualification,probe=currentProbe,generation=epoch();
      if(!previous||previous.epoch!==generation||!worker.available)return false;
      busy=true;
      try{
        const result=await worker.qualify(probe.project,probe.rate,probe.minimum,tables,false);
        if(closed||!canPrepare()||generation!==epoch()||report!==currentReport||
           currentQualification!==previous)return false;
        if(!Number.isInteger(result.budget)||result.budget<previous.budget||
           result.budget>probe.project.tracks.length){
          invalidatePreparation();return false;
        }
        currentQualification=localQualification={...previous,at:Date.now()};
        // Only a subsequent healthy render diagnostic can publish across sessions.
        return true;
      }catch{invalidatePreparation();return false;}
      finally{busy=false;prune();}
    },
    async prepare(project,bpm,frames,options,playbackOptions={},mark,reportWorker){
      if(closed||busy||!canPrepare())throw Error('Scalable Studio must be suspended and available');
      busy=true;
      try{
        // One immutable workload owns both admission and graph construction.
        // The caller can edit its project while the qualification Worker runs.
        project=structuredClone(project);
        const rate=context.sampleRate;
        const freezeOptions={paged:true,...options};
        freezeOptions.liveIds=freezeOptions.liveIds?.slice();
        freezeOptions.freezeIds=freezeOptions.freezeIds?.slice();
        // Preserve the planner's defaults when the caller supplied no selection.
        if(freezeOptions.liveIds===undefined)delete freezeOptions.liveIds;
        if(freezeOptions.freezeIds===undefined)delete freezeOptions.freezeIds;
        let liveBudget=freezeOptions.maxLive??4;
        let qualificationRecord=null,probe=null;
        const preparationEpoch=epoch();
        const assertQualificationCurrent=()=>{
          if(preparationEpoch!==epoch()||
            (qualificationRecord&&!valid(qualificationRecord,qualificationRecord.key)))
            throw Error('Studio capacity qualification expired or invalidated');
        };
        if(measureCapacity && freezeOptions.maxLive===undefined){
          const plan=planStudioFreeze(project,rate,bpm,frames,{...freezeOptions,maxLive:MAX_WEB_LIVE});
          const byId=new Map(plan.snapshot.tracks.map(track=>[track.trackId,track]));
          const tracks=[...plan.live].map(id=>({
            ...byId.get(id),events:[],volume:0.05,pan:0,mute:false,solo:false
          }));
          if(tracks.length){
            const minimum=Math.max(1,plan.requiredLive);
            const key=JSON.stringify([rate,bpm,minimum,sharedPreparation,
              globalThis.crossOriginIsolated===true,tracks.map(t=>[
                t.trackId,t.nativePatch,t.midiChannel,byId.get(t.trackId).events,t.automation,t.deviceAutomationVersion
              ])]);
            probe={project:{format:project.format,version:project.version,tracks,focusedTrackIndex:0,masterTrimDb:0},rate,minimum};
            const prior=[localQualification,cache?.qualification].find(record=>valid(record,key));
            if(prior){
              qualificationRecord=prior;
            }else{
              mark?.('capacityProbeStart');
              const qualification=await worker.qualify(probe.project,rate,minimum,tables,!!reportWorker);
              if(preparationEpoch!==epoch()||closed||!canPrepare())
                throw Error('Studio capacity qualification invalidated');
              if(qualification.timings)reportWorker?.(qualification.timings);
              mark?.('capacityProbeEnd');
              if(!Number.isInteger(qualification.budget)||qualification.budget<minimum||
                qualification.budget>tracks.length)throw Error('Selected live tracks exceed the measured CPU budget');
              qualificationRecord={key,budget:qualification.budget,at:Date.now(),epoch:preparationEpoch};
            }
            assertQualificationCurrent();
            localQualification=qualificationRecord;
            liveBudget=qualificationRecord.budget;
          }
        }
        mark?.('freezePreparationStart');
        const result=await coordinator.prepare(project,rate,bpm,frames,request=>worker.render({...request,tables}),{...freezeOptions,maxLive:liveBudget});
        if(closed||!canPrepare())throw Error('Scalable Studio preparation cancelled');
        assertQualificationCurrent();
        mark?.('freezePreparationEnd');
        const isolated=sharedPreparation&&globalThis.crossOriginIsolated===true&&typeof SharedArrayBuffer==='function';
        if(!isolated && prepareTables && !tables && result.report.live){
          mark?.('oscillatorTablesStart');
          tables=await worker.tables();
          mark?.('oscillatorTablesEnd');
          if(cache)cache.tables=tables;
        }
        if(closed||!canPrepare())throw Error('Scalable Studio preparation cancelled');
        const prepareShared=isolated?async(p,pages,sources)=>{
          sharedModules??=loadSharedModules(base);
          const [initializer,attachment]=await sharedModules;
          if(closed)throw Error('Scalable Studio preparation cancelled');
          // A separate Worker per shared graph keeps an active stream from
          // waiting behind freeze renders or construction of its replacement.
          const graphWorker=createFreezeWorkerClient(module,base+'studio-freeze-worker.mjs');
          const channel=sources.length?new MessageChannel():null;
          try{
            const prepared=await graphWorker.prepareGraph(initializer,p,rate,liveBudget,pages,sources,channel?.port1);
            if(!channel)graphWorker.dispose();
            return {...prepared,module:attachment,pagePort:channel?.port2,
              dispose(){channel?.port2.close();if(channel)graphWorker.dispose();}};
          }catch(error){channel?.port1.close();channel?.port2.close();graphWorker.dispose();throw error;}
        }:undefined;
        assertQualificationCurrent();
        const node=await constructNode(context,result.project,module,base,{...playbackOptions,tables,liveBudget},allowRunning,prepareShared,mark);
        try{
          if(closed)throw Error('Scalable Studio session closed');
          assertQualificationCurrent();
        }catch(error){node.dispose();throw error;}
        candidates.set(node,result.project.tracks.flatMap(track=>track.frozen?.name?[track.frozen.name]:[]));
        const liveIndices=new Map();
        result.project.tracks.forEach((track,index)=>{if(!track.frozen)liveIndices.set(track.trackId,index);});
        const report={...result.report,liveBudget};
        currentReport=report;currentQualification=qualificationRecord;currentProbe=probe;
        return {...node,liveIndices,report,dispose(){
          if(currentReport===report){currentReport=null;currentQualification=null;currentProbe=null;}
          candidates.delete(node);node.dispose();prune();
        }};
      }finally{busy=false;prune();}
    },
    dispose(){closed=true;coordinator.cancel();worker.dispose();for(const node of candidates.keys())node.dispose();candidates.clear();}
  };
}
