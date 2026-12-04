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
