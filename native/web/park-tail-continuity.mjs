// The actual shipping WASM, exercised through the real worklet class.
// Compare a retained stopped graph against an uninterrupted stopped native
// renderer, then resume both during the drain without resetting FX history.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
let Processor;
globalThis.AudioWorkletProcessor=class {
  constructor(){this.messages=[];this.port={postMessage:m=>this.messages.push(m)};}
};
globalThis.registerProcessor=(_name,ctor)=>{Processor=ctor;};
globalThis.currentFrame=0;
globalThis.sampleRate=48000;
await import('../../src/engine/shared/studio-worklet.mjs');
const [directory,fixture]=process.argv.slice(2);
const module=await WebAssembly.compile(await readFile(join(directory,'studio.wasm')));
const source=JSON.parse(await readFile(fixture,'utf8'));
const track=source.tracks[0];
const project={...source,focusedTrackIndex:0,tracks:[{
  ...track,volume:.5,pan:0,mute:false,solo:false,midiChannel:0,
  events:[{tick:0,type:'noteOn',midi:60,velocity:.8},{tick:1920,type:'noteOff',midi:60}],
  nativePatch:{...track.nativePatch,patch:{...track.nativePatch.patch,
    delayTime:.25,delayMix:.65,delayFb:.4,revMix:.7,revSize:1.5}}
}]};
for(const rate of [44100,48000]){
  globalThis.sampleRate=rate;
  globalThis.currentFrame=0;
  const make=()=>new Processor({processorOptions:{module,project,monitor:true,parked:true}});
  const retained=make(),reference=make();
  const a=[[new Float32Array(128),new Float32Array(128)]];
  const b=[[new Float32Array(128),new Float32Array(128)]];
  const compare=()=>{
    assert.equal(retained.process([],a),true);
    assert.equal(reference.process([],b),true);
    assert.deepEqual(a,b,'retained PCM must match the stopped native reference');
    globalThis.currentFrame+=128;
  };
  const play=()=>({type:'transport',beat:0,bpm:120,playing:true,frame:currentFrame});
  retained.receive(play());reference.receive(play());
  for(let i=0;i<128;i++)compare();
  const stop={type:'transport',beat:0,bpm:120,playing:false,useCurrentBeat:true,frame:currentFrame};
  retained.receive(stop);reference.receive(stop);compare();
  retained.receive({type:'park',id:1});
  assert.equal(retained.messages.at(-1).accepted,true);
  reference.receive({type:'panic'});
  const stoppedBeat=retained.engine.beatAt();
  let peak=0;
  // Stop interval crosses delayed repeats, not just the first release block.
  for(let i=0;i<Math.ceil(.4*rate/128);i++){
    compare();
    for(const ch of a[0])for(const x of ch)peak=Math.max(peak,Math.abs(x));
    assert.equal(retained.engine.beatAt(),stoppedBeat);
    assert.equal(retained.engine.playing(),false);
  }
  assert.ok(peak>1e-5,'fixture must contain a real effect tail');
  assert.equal(retained.parkDraining,true);
  retained.receive(play());reference.receive(play());
  for(let i=0;i<64;i++)compare();
  assert.equal(retained.parkDraining,false);
  assert.equal(retained.engine.playing(),true);
  retained.receive({type:'dispose'});reference.receive({type:'dispose'});
  console.log('PASS stopped-tail PCM and early restart continuity at '+rate+' Hz; tail peak '+peak);
}
