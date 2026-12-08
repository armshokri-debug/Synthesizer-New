import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const type=process.env.BROWSER==='webkit'?webkit:chromium;
const browser=await type.launch({headless:true});
try {
 const page=await browser.newPage();
 const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.addInitScript(()=>{
   // Synthetic input only. Actual Web Audio graph, recorder worklet, WAV and IndexedDB.
   Object.defineProperty(navigator.mediaDevices,'getUserMedia',{configurable:true,value:async()=>{
     const ctx=new AudioContext();await ctx.resume();
     const destination=ctx.createMediaStreamDestination(), tone=ctx.createOscillator(), gain=ctx.createGain();
     gain.gain.value=.2;tone.connect(gain);gain.connect(destination);tone.start();
     const track=destination.stream.getAudioTracks()[0], stop=track.stop.bind(track);
     track.stop=()=>{stop();try{tone.stop();}catch{}void ctx.close();};
     return destination.stream;
   }});
 });
 await page.goto('http://127.0.0.1:4178/audio-input-lab.html');
 await page.locator('#record').click();
 await page.locator('#status').filter({hasText:'Recording input'}).waitFor({timeout:15000});
 await page.waitForTimeout(650);
 await page.locator('#stop').click();
 await page.locator('article[data-saved="true"]').waitFor({timeout:15000});
 const id=await page.locator('article').getAttribute('data-asset');
 assert.ok(id);
 const audio=page.locator('audio');
 await audio.evaluate(a=>a.play());
 await page.waitForFunction(()=>document.querySelector('audio').currentTime>0);
 await page.reload();
 await page.locator('article[data-saved="true"]').waitFor({timeout:15000});
 assert.equal(await page.locator('article').getAttribute('data-asset'),id);
 assert.equal(await page.locator('article').count(),1);
 assert.equal(await page.locator('canvas').count(),1);
 assert.equal(errors.length,0,errors.join('\n'));
 console.log('PASS external audio: synthetic stream, real worklet, WAV, waveform, playback, IndexedDB recovery',process.env.BROWSER);
}finally{await browser.close();}
