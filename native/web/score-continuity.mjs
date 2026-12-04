import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createStudioWasm, prepareStudioScore } from '../../src/engine/shared/studio-wasm.mjs';

const [directory, fixture] = process.argv.slice(2);
const [portable, initializer, attachment] = await Promise.all(
  ['studio.wasm','studio-shared-prepare.wasm','studio-shared-attach.wasm']
    .map(async name => WebAssembly.compile(await readFile(join(directory,name))))
);
const source = JSON.parse(await readFile(fixture,'utf8'));
const note = (tick,type,midi) => ({tick,type,midi,velocity:0.8});
const events = [note(0,'noteOn',60),note(50,'noteOff',60),
  note(120,'noteOn',69),note(160,'noteOff',69)];
const outgoing = [events[0],events[1],note(150,'noteOn',69),events[3]];

function render(rate, block, isolated, update, changeMixer = false) {
  const track = source.tracks[0];
  const project = {...source,focusedTrackIndex:0,tracks:[{
    ...track,volume:.5,pan:0,mute:false,solo:false,events:update?outgoing:events,
    nativePatch:{...track.nativePatch,patch:{...track.nativePatch.patch,revMix:.8}}
  }]};
  let engine;
  if (isolated) {
    const memory = new WebAssembly.Memory({initial:4096,maximum:4096,shared:true});
    createStudioWasm(initializer,rate,project,undefined,undefined,4,memory);
    engine = createStudioWasm(attachment,rate,project,undefined,undefined,4,memory,true);
  } else engine = createStudioWasm(portable,rate,project);
  const output = [new Float32Array(8192),new Float32Array(8192)];
  try {
    assert(engine.transport(0,120,true));
    for (let frame=0;frame<output[0].length;frame+=block) {
      if (frame===0) assert(engine.live(5,144,72,110,true,0));
      if (frame===512&&update) {
        const bad = prepareStudioScore([note(0,'noteOn',70),...events.slice(1)]);
        assert.equal(engine.replaceScore([{track:0,events:bad}]),false);
        assert(engine.replaceScore([{track:0,events:prepareStudioScore(events)}]));
      }
      if (frame===512&&changeMixer) {
        const mixer=engine.prepareMixer({
          format:'sy1-native-studio-mixer',version:1,projectId:project.editableProject.id,
          masterTrimDb:project.masterTrimDb,tracks:[
            {trackId:track.trackId,volume:.31,pan:0,mute:false,solo:false}
          ]
        });
        assert(mixer&&engine.applyMixer(mixer));
      }
      if (frame===1536) assert(engine.live(7,128,72,0,true,0));
      assert(engine.renderClocked(...output,frame,block,false));
    }
    assert(output[0].some(value=>Math.abs(value)>1e-5));
    return output;
  } finally { engine.dispose(); }
}

for (const rate of [44100,48000]) {
  for (const block of [32,64,128,256]) {
    const reference = render(rate,block,false,false);
    for (const isolated of [false,true]) assert.deepEqual(render(rate,block,isolated,true),reference);
    const mixed=render(rate,block,false,false,true);
    assert.deepEqual(render(rate,block,true,false,true),mixed);
    for (let channel=0;channel<2;channel++) {
      assert.deepEqual(mixed[channel].subarray(0,512),reference[channel].subarray(0,512));
      // Compare the same renderer frames, after the 12 ms mixer ramp settles.
      const power=pcm=>pcm.subarray(6144).reduce((sum,value)=>sum+value*value,0);
      const originalPower=power(reference[channel]);
      assert(originalPower>0);
      const ratio=Math.sqrt(power(mixed[channel])/originalPower);
      assert(Math.abs(ratio-.31/.5)<.01,`unexpected gain ratio ${ratio} at ${rate}/${block}`);
    }
  }
}
console.log('PASS: identical uninterrupted and edited Web PCM, private and shared WASM, 8 rate/buffer pairs');
console.log('PASS: frame-matched mixer gain change, unchanged prefix and exact private/shared PCM');
