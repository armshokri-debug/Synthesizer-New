// Control/lifecycle test only. Fake nodes and an empty WASM module are not DSP evidence.
import assert from 'node:assert/strict';
import {sharedStudioBase,prepareStudioModules,prepareSharedStudioNode,createScalableStudioSession} from '../../src/engine/shared/studio-node.mjs';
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
  constructor(){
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
