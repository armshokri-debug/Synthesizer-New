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
const BUDGET_TTL_MS = 60000;
function preparationCache(context,base) {
  let entries=preparationCaches.get(context);
  if(!entries){entries=new Map();preparationCaches.set(context,entries);}
  let entry=entries.get(base);
  if(!entry){entry={tables:undefined,qualification:null};entries.set(base,entry);}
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

// The private preview fetches protected scripts with the page's credentials.
// Standalone bundles have no nested imports that could require another login.
const bundledModules = new Map();
function rendererURL(base,name,bundled){
  if(!bundled)return base+name+'.mjs';
  const url=base+name+'.bundle.mjs';
  if(!bundledModules.has(url)){
    const loading=(async()=>{
      const response=await fetch(url,{credentials:'same-origin'});
      if(!response.ok)throw Error(`Studio module fetch failed: ${response.status}`);
      return URL.createObjectURL(new Blob([await response.arrayBuffer()],{type:'text/javascript'}));
    })().catch(error=>{bundledModules.delete(url);throw error;});
    bundledModules.set(url,loading);
  }
  return bundledModules.get(url);
}

function loadWorklet(context,url){
  let modules=workletModules.get(context);
  if(!modules){modules=new Map();workletModules.set(context,modules);}
  if(!modules.has(url)){
    modules.set(url,context.audioWorklet.addModule(url).catch(error=>{modules.delete(url);throw error;}));
  }
  return modules.get(url);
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
async function constructNode(context,project,module,base,playbackOptions={},allowRunning=false,prepareShared,workletURL=base+'studio-worklet.mjs'){
  const canPrepare=()=>context.state==='suspended'||(allowRunning&&context.state==='running');
  if(!canPrepare())throw Error('AudioContext unavailable for Studio preparation');
  await loadWorklet(context,workletURL);
  if(!canPrepare())throw Error('AudioContext changed state during preparation');
  const pager=createStudioPager(project,context.sampleRate,!!prepareShared);
  const initialTransport=playbackOptions.initialTransport;
  const bpm=project.tracks?.find(t=>t.frozen?.paged)?.frozen.bpm;
  const initialPages=pager?await pager.preparePosition(initialTransport??{beat:0,bpm,playing:false}):null;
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
  let node;
  try { node=new AudioWorkletNode(context,'sy1-shared-studio-experimental',{
    numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2],
    processorOptions:{...playbackOptions,module:shared?.module??module,project:renderProject,
      sharedMemory:shared?.memory,sharedOwner:shared?.owner,
      freezePages:shared?undefined:initialPages?.freezePages,pageEpoch:initialPages?.pageEpoch}
  }); }catch(error){shared?.dispose();pager?.dispose();throw error;}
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
  const close=()=>{
    if(closed)return;
    closed=true;clearTimeout(readyTimer);pager?.dispose();shared?.dispose();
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
    if(data?.type==='ready'&&!settled){settled=true;clearTimeout(readyTimer);resolveReady(data.setup);}
    else if(data?.type==='pagePosition'){
      if(shared?.pagePort)node.port.postMessage({type:'pageWake'});
      pager?.position(data,(m,buffers)=>node.port.postMessage(m,buffers),fail);
    }
    else if(data?.type==='rendered' && data.frames===playbackOptions.renderFrames)resolveFinished();
    else if(data?.type==='error')fail(data.reason??'Shared Studio error');
  };
  node.port.onmessageerror=()=>fail('Shared Studio message error');
  node.onprocessorerror=()=>fail('Shared Studio processor failed');
  readyTimer=setTimeout(()=>fail('Shared Studio processor readiness timed out'),10000);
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
  allowRunning=false,prepareTables=true,measureCapacity=false,sharedPreparation=false,reusePreparation=false,bundledModules=false
}={}){
  const canPrepare=()=>context.state==='suspended'||(allowRunning&&context.state==='running');
  base=sharedStudioBase(base);
  const moduleStart=performance.now();
  const [module,workerURL,workletURL]=await Promise.all([
    loadModule(base),rendererURL(base,'studio-freeze-worker',bundledModules),
    rendererURL(base,'studio-worklet',bundledModules)
  ]);
  const coordinator=new StudioFreezeCoordinator();
  const moduleMs=performance.now()-moduleStart;
  const worker=createFreezeWorkerClient(module,workerURL);
  let sharedModules;
  const cache=reusePreparation?preparationCache(context,base):null;
  let closed=false,busy=false,tables=cache?.tables;
  let capacityKey='', measuredBudget=0;
  let verifiedKey='', verifiedBudget=0;
  const invalidatePreparation=()=>{if(cache)cache.qualification=null;verifiedKey='';verifiedBudget=0;};
  const candidates=new Map();
  const prune=()=>{
    if(busy||closed)return;
    worker.prune(new Set([...coordinator.retainedFiles(),...Array.from(candidates.values()).flat()]));
  };
  return {
    get sampleRate(){return context.sampleRate;},
    invalidatePreparation,
    observePreparation(diagnostics,report){
      if(!cache)return;
      if(diagnostics.frameGaps||diagnostics.overFrames||
        Number.isFinite(diagnostics.renderLoad)&&diagnostics.renderLoad>40){
        invalidatePreparation();return;
      }
      if(verifiedKey&&verifiedBudget===report.liveBudget&&diagnostics.renderLoad!==null&&
        Number.isFinite(diagnostics.renderLoad)&&diagnostics.renderLoad>=0){
        cache.qualification={key:verifiedKey,budget:verifiedBudget,at:Date.now()};
      }
    },
    async prepare(project,bpm,frames,options,playbackOptions={}){
      if(closed||busy||!canPrepare())throw Error('Scalable Studio must be suspended and available');
      busy=true;
      const planningStart=performance.now();
      try{
        const rate=context.sampleRate;
        const freezeOptions={paged:true,...options};
        let liveBudget=freezeOptions.maxLive??4;
        if(measureCapacity && freezeOptions.maxLive===undefined){
          const plan=planStudioFreeze(project,rate,bpm,frames,{...freezeOptions,maxLive:MAX_WEB_LIVE});
          const byId=new Map(plan.snapshot.tracks.map(track=>[track.trackId,track]));
          const tracks=[...plan.live].map(id=>({
            ...byId.get(id),events:[],volume:0.05,pan:0,mute:false,solo:false
          }));
          if(tracks.length){
            const key=JSON.stringify([rate,plan.requiredLive,tracks.map(t=>[t.trackId,t.nativePatch])]);
            if(key!==capacityKey){
              const prior=cache?.qualification;
              if(prior?.key===key&&Date.now()-prior.at<=BUDGET_TTL_MS){
                measuredBudget=prior.budget;
              }else{
                measuredBudget=await worker.qualify({
                  format:project.format,version:project.version,tracks,focusedTrackIndex:0,masterTrimDb:0
                },rate,Math.max(1,plan.requiredLive),tables);
              }
              capacityKey=key;
            }
            if(!measuredBudget)throw Error('Selected live tracks exceed the measured CPU budget');
            liveBudget=measuredBudget;
            verifiedKey=key;verifiedBudget=measuredBudget;
          }
        }
        const qualificationMs=performance.now()-planningStart;
        const freezeStart=performance.now();
        const result=await coordinator.prepare(project,rate,bpm,frames,request=>worker.render({...request,tables}),{...freezeOptions,maxLive:liveBudget});
        if(closed||!canPrepare())throw Error('Scalable Studio preparation cancelled');
        const isolated=sharedPreparation&&globalThis.crossOriginIsolated===true&&typeof SharedArrayBuffer==='function';
        if(!isolated && prepareTables && !tables && result.report.live){
          tables=await worker.tables();
          if(cache)cache.tables=tables;
        }
        if(closed||!canPrepare())throw Error('Scalable Studio preparation cancelled');
        const prepareShared=isolated?async(p,pages,sources)=>{
          sharedModules??=loadSharedModules(base);
          const [initializer,attachment]=await sharedModules;
          if(closed)throw Error('Scalable Studio preparation cancelled');
          // A separate Worker per shared graph keeps an active stream from
          // waiting behind freeze renders or construction of its replacement.
          const graphWorker=createFreezeWorkerClient(module,workerURL);
          const channel=sources.length?new MessageChannel():null;
          try{
            const prepared=await graphWorker.prepareGraph(initializer,p,rate,liveBudget,pages,sources,channel?.port1);
            if(!channel)graphWorker.dispose();
            return {...prepared,module:attachment,pagePort:channel?.port2,
              dispose(){channel?.port2.close();if(channel)graphWorker.dispose();}};
          }catch(error){channel?.port1.close();channel?.port2.close();graphWorker.dispose();throw error;}
        }:undefined;
        const freezeAndTablesMs=performance.now()-freezeStart;
        const constructionStart=performance.now();
        const node=await constructNode(context,result.project,module,base,{...playbackOptions,tables,liveBudget},allowRunning,prepareShared,workletURL);
        if(closed){node.dispose();throw Error('Scalable Studio session closed');}
        candidates.set(node,result.project.tracks.flatMap(track=>track.frozen?.name?[track.frozen.name]:[]));
        const liveIndices=new Map();
        result.project.tracks.forEach((track,index)=>{if(!track.frozen)liveIndices.set(track.trackId,index);});
        return {...node,liveIndices,report:{...result.report,liveBudget,preparation:{moduleMs,qualificationMs,freezeAndTablesMs,constructionMs:performance.now()-constructionStart}},dispose(){candidates.delete(node);node.dispose();prune();}};
      }finally{busy=false;prune();}
    },
    dispose(){closed=true;coordinator.cancel();worker.dispose();for(const node of candidates.keys())node.dispose();candidates.clear();}
  };
}
