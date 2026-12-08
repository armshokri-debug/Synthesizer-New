import { expect, test } from "bun:test";
import { encodeWav } from "../src/engine/daw";
import { inspectAudioTake, makeAudioAsset, makeAudioClip } from "../src/studio/audio-assets";
const take = () => ({wav: encodeWav([[new Float32Array([0,.5,-1,0])],[new Float32Array([0,-.5,1,0])]],4,48000),frames:4,sampleRate:48000,firstFrame:100,endFrame:104});
test("waveform captures extrema from both channels without changing PCM", async () => {
  const t=take(), peaks=await inspectAudioTake(t,2);
  expect(peaks[0][0]).toBeLessThan(-.49); expect(peaks[0][1]).toBeGreaterThan(.49);
  expect(peaks[1]).toEqual([-1,1]);
  const asset=await makeAudioAsset("project-1",t);
  expect(asset.wav).toBe(t.wav); expect(asset.frames).toBe(4);
  expect(makeAudioClip(asset,2,1,2)).toEqual({assetId:asset.id,startSeconds:2,sourceFrame:1,frames:2});
});
test("malformed assets and out-of-source clips fail instead of padding silence", async () => {
  const t=take();
  for(const invalid of [{...t,frames:5},{...t,sampleRate:44100},{...t,endFrame:105},{...t,wav:t.wav.slice(0,45)}]){
    let rejected=false;try{await inspectAudioTake(invalid);}catch{rejected=true;}expect(rejected).toBe(true);
  }
  const asset=await makeAudioAsset("project-1",t);
  let rejected=false;try{makeAudioClip(asset,0,3,2);}catch{rejected=true;}expect(rejected).toBe(true);
});
