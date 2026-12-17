// Control/lifecycle test only. Fake nodes and an empty WASM module are not DSP evidence.
import assert from 'node:assert/strict';
import {sharedStudioBase,prepareStudioModules,prepareStudioWorklet,prepareSharedStudioNode,createScalableStudioSession} from '../../src/engine/shared/studio-node.mjs';
assert.equal(sharedStudioBase('./shared-studio/','https://example.org/Synthesizer-New/index.html'),'https://example.org/Synthesizer-New/shared-studio/');
assert.equal(sharedStudioBase('/shared-studio','https://example.org/Synthesizer-New/'),'https://example.org/shared-studio/');
globalThis.document={baseURI:'https://example.org/Synthesizer-New/'};
let requested=[];
globalThis.fetch=async url=>{requested.push(url);return {ok:true,arrayBuffer:async()=>new Uint8Array([0,97,115,109,1,0,0,0]).buffer};};
const fetchFixture=globalThis.fetch;
globalThis.fetch=async()=>({ok:false,status:503});
await assert.rejects(prepareStudioModules(),/WASM fetch failed: 503/);
globalThis.fetch=fetchFixture;
await Promise.all([prepareStudioModules(),prepareStudioModules()]);
assert.deepEqual(requested,['https://example.org/Synthesizer-New/shared-studio/studio.wasm']);
class FakeNode {
  constructor(_context,_name,options){
    this.options=options;
    this.closed=0;this.disconnected=0;this.messages=[];
    this.port={close:()=>this.closed++,postMessage:m=>{
      this.messages.push(m);
      if(m.type==='dispose')queueMicrotask(()=>this.port.onmessage?.({data:{type:'disposed'}}));
    }};
  }
  disconnect(){this.disconnected++;}
}
globalThis.AudioWorkletNode=FakeNode;
const ctx={state:'suspended',sampleRate:48000,audioWorklet:{addModule:async url=>requested.push(url)}};
let candidate=await prepareSharedStudioNode(ctx,{});
assert.deepEqual(requested,['https://example.org/Synthesizer-New/shared-studio/studio.wasm','https://example.org/Synthesizer-New/shared-studio/studio-worklet.mjs']);
candidate.node.port.onmessage({data:{type:'ready'}});await candidate.ready;
let error;candidate.onError(reason=>error=reason);candidate.node.onprocessorerror();await Promise.resolve();assert.equal(error,'Shared Studio processor failed');assert.deepEqual(candidate.node.messages,[{type:'dispose'}]);assert.equal(candidate.node.closed,1);assert.equal(candidate.node.disconnected,1);candidate.dispose();assert.equal(candidate.node.closed,1);
candidate=await prepareSharedStudioNode(ctx,{});candidate.node.port.onmessage({data:{type:'error',reason:'initialization failed'}});await assert.rejects(candidate.ready,/initialization failed/);assert.equal(candidate.node.closed,1);
candidate=await prepareSharedStudioNode(ctx,{});candidate.dispose();await assert.rejects(candidate.ready,/disposed/);assert.equal(candidate.node.closed,1);
ctx.state='running';await assert.rejects(prepareSharedStudioNode(ctx,{}),/Suspend/);ctx.state='suspended';
// Session shutdown also disposes any prepared graph, even when ready is pending.
globalThis.Worker=class{terminate(){this.terminated=true;}};
const session=await createScalableStudioSession(ctx,'./shared-studio/',{prepareTables:false});
const project={format:'sy1-native-studio-playback',version:1,focusedTrackIndex:0,tracks:[{trackId:'a',nativePatch:{},events:[],midiChannel:0}]};
candidate=await session.prepare(project,120,128);session.dispose();await assert.rejects(candidate.ready,/disposed/);assert.equal(candidate.node.closed,1);await assert.rejects(session.prepare(project,120,128),/available/);
console.log('PASS: relative deployment paths, preload reuse and retry, initialization and runtime failure cleanup, idempotent disposal, suspended-context guard, session shutdown; control only');


// Qualification regression: fake Worker replies test ownership and invalidation,
// not actual DSP headroom. The real browser gates still measure the renderer.
let probes=0,reply,delayProbe=false,replyBudget=1;
globalThis.Worker=class{
  postMessage(m){
    assert.equal(m.type,'qualify');++probes;
    const finish=()=>this.onmessage?.({data:{id:m.id,type:'qualified',budget:replyBudget}});
    if(delayProbe)reply=finish;else queueMicrotask(finish);
  }
  terminate(){}
};
const originalNow=Date.now;
let now=100000;
Date.now=()=>now;
const opts={prepareTables:false,measureCapacity:true,reusePreparation:true};
const measured=await createScalableStudioSession(ctx,'./shared-studio/',opts);
const prepare=(s,p=project)=>s.prepare(p,120,128);
const healthy={frameGaps:0,overFrames:0,renderLoad:10};
try{
  const first=await prepare(measured);assert.equal(probes,1);
  measured.observePreparation(healthy,first.report);
  const second=await prepare(measured);assert.equal(probes,1);
  measured.observePreparation({frameGaps:1},second.report);
  measured.observePreparation(healthy,first.report);
  const third=await prepare(measured);assert.equal(probes,2);
  measured.observePreparation(healthy,third.report);
  const other=await createScalableStudioSession(ctx,'./shared-studio/',opts);
  try{
    const cached=await prepare(other);assert.equal(probes,2);
    measured.invalidatePreparation();
    other.observePreparation(healthy,cached.report);
    await prepare(other);assert.equal(probes,3);
    now+=60001;
    await prepare(other);assert.equal(probes,4);
    await prepare(other,{...project,tracks:[{...project.tracks[0],events:[{tick:0,type:'noteOn',midi:60}]}]});
    assert.equal(probes,5);
    other.invalidatePreparation();
    delayProbe=true;
    const pending=prepare(other);
    assert.equal(probes,6);
    other.invalidatePreparation();reply();delayProbe=false;
    await assert.rejects(pending,/invalidated/);
    replyBudget=0;
    await assert.rejects(prepare(other),/measured CPU budget/);
    replyBudget=1;
    await prepare(other);assert.equal(probes,8);
  }finally{other.dispose();}
}finally{measured.dispose();Date.now=originalNow;}
// Non-sharing sessions must invalidate their own measured budget as well.
const local=await createScalableStudioSession(ctx,'./shared-studio/',{...opts,reusePreparation:false});
try{
  const a=await prepare(local);assert.equal(probes,9);
  local.observePreparation({overFrames:1},a.report);
  await prepare(local);assert.equal(probes,10);
}finally{local.dispose();}
console.log('PASS: capacity cache invalidation, retired reports, cross-session epoch, expiry, workload changes, in-flight invalidation and failed probe rejection (control only)');

// Worker preload ownership: no AudioContext/graph or qualification is created
// by preload. A claimed Worker survives its original owner's cancellation.
let warmWorkersCreated=0,warmProbes=0,warmTables=0,warmWorkersTerminated=0;
let rejectWarm=false,holdWarm=false,releaseWarm;
globalThis.Worker=class{
  constructor(){warmWorkersCreated++;}
  postMessage(m){
    if(m.type==='tables'){
      warmTables++;
      const finish=()=>this.onmessage?.({data:rejectWarm?
        {id:m.id,type:'error',reason:'warmup fixture failed'}:
        {id:m.id,type:'tables',tables:new ArrayBuffer(16)}});
      if(holdWarm)releaseWarm=finish;else queueMicrotask(finish);
    }else{
      assert.equal(m.type,'qualify');warmProbes++;
      queueMicrotask(()=>this.onmessage?.({data:{id:m.id,type:'qualified',budget:1}}));
    }
  }
  terminate(){warmWorkersTerminated++;}
};
const warmOptions={measureCapacity:true,prepareTables:true};
const warmAbort=new AbortController();
await prepareStudioModules('./shared-studio/',{prewarmWorker:true,signal:warmAbort.signal});
assert.equal(warmWorkersCreated,1);assert.equal(warmTables,1);assert.equal(warmProbes,0);
const warmed=await createScalableStudioSession(ctx,'./shared-studio/',warmOptions);
warmAbort.abort();
assert.equal(warmWorkersTerminated,0);
try{
  await prepare(warmed);
  assert.equal(warmWorkersCreated,1);assert.equal(warmProbes,1);assert.equal(warmTables,1);
}finally{warmed.dispose();}
const cancelled=new AbortController();
await prepareStudioModules('./shared-studio/',{prewarmWorker:true,signal:cancelled.signal});
cancelled.abort();
assert.equal(warmWorkersTerminated,2);
// A failed preload must not cache a broken Worker.
rejectWarm=true;
await assert.rejects(prepareStudioModules('./shared-studio/',{prewarmWorker:true}),/fixture failed/);
rejectWarm=false;
const fallback=await createScalableStudioSession(ctx,'./shared-studio/',warmOptions);
try{
  await prepare(fallback);
  assert.equal(warmProbes,2);assert.equal(warmWorkersCreated,4);
}finally{fallback.dispose();}
// In-flight handoff: the session joins the existing request, not a second Worker.
holdWarm=true;
const inFlight=prepareStudioModules('./shared-studio/',{prewarmWorker:true});
await Promise.resolve();await Promise.resolve();
assert.equal(warmWorkersCreated,5);
const joining=createScalableStudioSession(ctx,'./shared-studio/',warmOptions);
await Promise.resolve();await Promise.resolve();
releaseWarm();holdWarm=false;
await inFlight;
const joined=await joining;
try{
  await prepare(joined);
  assert.equal(warmWorkersCreated,5);assert.equal(warmProbes,3);
}finally{joined.dispose();}
console.log('PASS: asynchronous Worker prewarm, single ownership, cancellation, failure recovery, in-flight handoff and mandatory capacity probe (control only)');

// Registration is per context and URL, shared even while pending. Preload
// must not resume a context, allocate a graph, or cache a failed registration.
let registrations=0,releaseRegistration;
const pendingContext={state:'suspended',sampleRate:48000,audioWorklet:{
  addModule(url){
    assert.equal(url,'https://example.org/Synthesizer-New/shared-studio/studio-worklet.mjs');
    registrations++;
    return new Promise(resolve=>{releaseRegistration=resolve;});
  }
}};
const preload=prepareStudioWorklet(pendingContext);
const duplicate=prepareStudioWorklet(pendingContext);
await Promise.resolve();
assert.equal(registrations,1);
let graphResolved=false;
const graphPending=prepareSharedStudioNode(pendingContext,{}).then(n=>{graphResolved=true;return n;});
await Promise.resolve();await Promise.resolve();
assert.equal(graphResolved,false);
releaseRegistration();
await Promise.all([preload,duplicate]);
const registeredGraph=await graphPending;
assert.equal(registrations,1);assert.equal(pendingContext.state,'suspended');
registeredGraph.node.port.onmessage({data:{type:'ready'}});
await registeredGraph.ready;registeredGraph.dispose();
let attempts=0;
const anotherContext={state:'running',audioWorklet:{addModule:async()=>{
  if(++attempts===1)throw Error('registration fixture failure');
}}};
await assert.rejects(prepareStudioWorklet(anotherContext),/registration fixture failure/);
await Promise.all([prepareStudioWorklet(anotherContext),prepareStudioWorklet(anotherContext)]);
assert.equal(attempts,2);
await assert.rejects(prepareStudioWorklet({state:'closed',audioWorklet:{addModule(){throw Error('must not register');}}}),/unavailable/);
console.log('PASS context-local asynchronous AudioWorklet registration, pending graph gate, failure retry and closed-context rejection (control only)');

// The first suspended renderer must not time out before activation.
const callbacks=new Set(),timers=new Map();
const realSet=setTimeout,realClear=clearTimeout;
let timerId=0;
const safari={state:'suspended',sampleRate:48000,audioWorklet:{addModule:async()=>{}},
  addEventListener(type,fn){assert.equal(type,'statechange');callbacks.add(fn);},
  removeEventListener(type,fn){callbacks.delete(fn);}
};
globalThis.setTimeout=(fn,ms)=>{const id=++timerId;timers.set(id,{fn,ms});return id;};
globalThis.clearTimeout=id=>timers.delete(id);
const parkedSession=await createScalableStudioSession(safari,'./shared-studio/',{allowRunning:true,prepareTables:false});
try{
  const parked=await parkedSession.prepare(project,120,128,{}, {parked:true});
  assert.equal(timers.size,0);
  assert.equal(callbacks.size,1);
  safari.state='running';for(const cb of callbacks)cb();
  assert.equal([...timers.values()].filter(t=>t.ms===10000).length,1);
  parked.node.port.onmessage({data:{type:'ready'}});
  await parked.ready;
  assert.equal(timers.size,0);assert.equal(callbacks.size,0);
}finally{parkedSession.dispose();globalThis.setTimeout=realSet;globalThis.clearTimeout=realClear;}
let renewalProbes=0,renewBudget=1,renewDelay=false,finishRenew;
globalThis.Worker=class{
  postMessage(m){
    assert.equal(m.type,'qualify');renewalProbes++;
    const done=()=>this.onmessage?.({data:{id:m.id,type:'qualified',budget:renewBudget}});
    if(renewDelay)finishRenew=done;else queueMicrotask(done);
  }
  terminate(){}
};
const renewSession=await createScalableStudioSession(safari,'./shared-studio/',{allowRunning:true,prepareTables:false,measureCapacity:true});
try{
  const initial=await renewSession.prepare(project,120,128);
  assert.equal(renewalProbes,1);
  assert.equal(await renewSession.renewPreparation(initial.report),true);
  assert.equal(renewalProbes,2);
  renewDelay=true;
  const renewal=renewSession.renewPreparation(initial.report);
  renewSession.invalidatePreparation();finishRenew();renewDelay=false;
  assert.equal(await renewal,false);
  const replacement=await renewSession.prepare(project,120,128);
  renewBudget=0;
  assert.equal(await renewSession.renewPreparation(replacement.report),false);
  assert.equal(await renewSession.renewPreparation(replacement.report),false);
}finally{renewSession.dispose();}
console.log('PASS suspended readiness and exact workload requalification');

// Mutation during qualification must not change the workload admitted by it.
let releaseSnapshot,holdSnapshot=true,snapshotProbes=0;
globalThis.Worker=class{
  postMessage(m){
    assert.equal(m.type,'qualify');snapshotProbes++;
    const finish=()=>this.onmessage?.({data:{id:m.id,type:'qualified',budget:1}});
    if(holdSnapshot)releaseSnapshot=finish;else queueMicrotask(finish);
  }
  terminate(){}
};
const snapshotSession=await createScalableStudioSession(ctx,'./shared-studio/',{prepareTables:false,measureCapacity:true});
try{
  const editable=structuredClone(project);
  const pending=snapshotSession.prepare(editable,120,128);
  assert.equal(snapshotProbes,1);
  editable.tracks[0].events.push({tick:0,type:'noteOn',midi:60});
  releaseSnapshot();holdSnapshot=false;
  const admitted=await pending;
  assert.deepEqual(admitted.node.options.processorOptions.project.tracks[0].events,[]);
  const updated=await snapshotSession.prepare(editable,120,128);
  assert.equal(snapshotProbes,2);
  assert.deepEqual(updated.node.options.processorOptions.project.tracks[0].events,editable.tracks[0].events);
}finally{snapshotSession.dispose();}
// Even explicitly budgeted preparations must not publish after invalidation.
const explicit=await createScalableStudioSession(ctx,'./shared-studio/',{prepareTables:false});
try{
  const pending=explicit.prepare(project,120,128,{maxLive:1});
  explicit.invalidatePreparation();
  await assert.rejects(pending,/invalidated/);
  const replacement=await explicit.prepare(project,120,128,{maxLive:1});
  assert.equal(replacement.report.liveBudget,1);
}finally{explicit.dispose();}
console.log('PASS immutable workload admission and explicit-budget generation invalidation (control only)');
